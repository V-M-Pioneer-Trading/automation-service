import type { Clock } from "./clock";
import type { EventLog } from "./eventLog";
import { logFailure } from "./failureDetail";
import { UpstreamCallError, type CopyStatus, type UnlabelledClients } from "./gameClients";
import { IntervalLoop } from "./intervalLoop";
import type { KnobRepo } from "./knobs";

/**
 * How often the check looks at agent-service's copy (meta#297). Fixed, not a
 * knob: the operator's decision is the reconcile period (`reconcile.intervalMinutes`),
 * and this only bounds how late a reconcile that is due is noticed. It is also
 * the retry spacing of a failed reconcile: one attempt per check, never a
 * tight loop.
 */
export const COPY_CHECK_INTERVAL_MS = 60_000;

/** An agent-service without the `/copy` routes is logged at most this often, never as an event. */
export const COPY_ABSENT_LOG_INTERVAL_MS = 60 * 60 * 1000;

/**
 * After a failed send the next attempt waits 1, 2, 4, 8 minutes, then this long
 * and stays there. Fixed, not a knob: a walk that keeps failing (the game
 * down, or a fleet that changed mid-walk) must not be retried every check, each
 * try can spend a partial walk of game requests.
 */
export const COPY_RETRY_CAP_MINUTES = 15;

const MINUTE_MS = 60_000;

/** The wait after the `failures`-th failure in a row: 1, 2, 4, 8, then the cap. */
export const retryDelayMs = (failures: number): number => Math.min(2 ** (failures - 1), COPY_RETRY_CAP_MINUTES) * MINUTE_MS;

/** A timestamp from agent-service as epoch ms, or null when absent or unreadable: unknown, never evidence. */
const instantOf = (value: string | null): number | null => {
  if (value === null) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
};

const isAbsent = (err: unknown): boolean => err instanceof UpstreamCallError && err.status === 404;

export interface CopyReconcilerDeps {
  clients: Pick<UnlabelledClients, "getCopyStatus" | "reconcileCopy">;
  knobs: KnobRepo;
  events: EventLog;
  clock: Clock;
}

/**
 * The only thing in this service that asks agent-service for a full reconcile
 * (the one call that spends game requests), and only from the clock: on start
 * and on the operator's timer. No rejection, error or anomaly ever comes here.
 * Independent of the autopilot's arm/pause/mode: the copy serves the
 * dashboard as much as the autopilot.
 */
export class CopyReconciler {
  private readonly loop: IntervalLoop;
  private lastAbsentLogAt: number | null = null;
  /** True after a failure was recorded, until a check succeeds: one event per spell, not per minute. */
  private failing = false;
  /** When this process's last successful send finished, on its own clock. The guard against a skewed remote timestamp. */
  private lastSentAt: number | null = null;
  /** The agent-service `startedAt` a successful reconcile has answered; one start reconcile per distinct value. */
  private startAnswered: string | null = null;
  private failuresInARow = 0;
  private retryNotBefore = 0;

  constructor(private readonly deps: CopyReconcilerDeps) {
    this.loop = new IntervalLoop(COPY_CHECK_INTERVAL_MS, () => this.tick());
  }

  start(): void {
    this.loop.start();
  }

  stop(): Promise<void> {
    return this.loop.stop();
  }

  /** Deterministic alternative to waiting on the real interval, see `IntervalLoop.runOnce`. */
  forceTick(): Promise<void> {
    return this.loop.runOnce();
  }

  /** A call, not a property read: stop() can land at any await (see AnomalyScheduler.isStopped). */
  private isStopped(): boolean {
    return this.loop.stopped;
  }

  /**
   * Whether a full reconcile is due. Only this process's clock decides the
   * earliest send, so a remote timestamp can delay a send but never bring one
   * forward:
   *
   *  - **start**: agent-service started (a `startedAt` this process has not
   *    seen answered) and its copy was never reconciled, or last before that
   *    start. At most one successful start reconcile per `startedAt`.
   *  - **timer**: the knob is above 0 and a period has passed since this
   *    process's last send *and* since agent-service's own `lastReconciledAt`
   *    (a button press or a start reconcile there pushes the next send later).
   *    A host clock ahead of agent-service's cannot make every check due: the
   *    local guard holds the next send one period after the last.
   *
   * An unreadable remote timestamp is unknown: the local guard alone decides.
   * With the knob at 0 only the start rule can fire.
   */
  private due(status: CopyStatus, nowMs: number, intervalMinutes: number): boolean {
    if (status.reconciling) return false;
    const last = instantOf(status.lastReconciledAt);
    const started = instantOf(status.startedAt);
    if (status.startedAt !== this.startAnswered) {
      if (status.lastReconciledAt === null) return true;
      if (last !== null && started !== null && last < started) return true;
    }
    if (intervalMinutes <= 0) return false;
    const period = intervalMinutes * MINUTE_MS;
    if (this.lastSentAt !== null && nowMs < this.lastSentAt + period) return false;
    return last === null || nowMs >= last + period;
  }

  private async tick(): Promise<void> {
    const { clients, knobs, clock } = this.deps;
    try {
      if (clock.now().getTime() < this.retryNotBefore) return;
      const status = await clients.getCopyStatus();
      if (this.isStopped()) return;
      const minutes = (await knobs.getValues())["reconcile.intervalMinutes"];
      if (this.isStopped()) return;
      if (!this.due(status, clock.now().getTime(), minutes)) {
        this.failing = false;
        return;
      }
      try {
        await clients.reconcileCopy();
      } catch (err) {
        if (!isAbsent(err)) {
          this.failuresInARow += 1;
          this.retryNotBefore = clock.now().getTime() + retryDelayMs(this.failuresInARow);
        }
        throw err;
      }
      this.failing = false;
      this.failuresInARow = 0;
      this.retryNotBefore = 0;
      this.lastSentAt = clock.now().getTime();
      this.startAnswered = status.startedAt;
    } catch (err) {
      if (isAbsent(err)) {
        this.noteAbsent();
        return;
      }
      await this.noteFailure(err);
    }
  }

  private noteAbsent(): void {
    const now = this.deps.clock.now().getTime();
    if (this.lastAbsentLogAt !== null && now - this.lastAbsentLogAt < COPY_ABSENT_LOG_INTERVAL_MS) return;
    this.lastAbsentLogAt = now;
    console.warn("automation-service: agent-service serves no /copy routes yet; no reconcile is sent");
  }

  private async noteFailure(err: unknown): Promise<void> {
    const request = logFailure("copy_reconcile_error", err);
    if (this.failing) return;
    this.failing = true;
    await this.deps.events.append("copy_reconcile_error", { request });
  }
}
