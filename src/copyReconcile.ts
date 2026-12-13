import type { Clock } from "./clock";
import type { EventLog } from "./eventLog";
import { logFailure } from "./failureDetail";
import { UpstreamCallError, type CopyStatus, type GameClients } from "./gameClients";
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
 * Whether a full reconcile is due. Pure, so the whole rule reads in one place:
 *
 *  - **start**: never reconciled, or agent-service started after its last
 *    reconcile (it has been restarted, so what it holds may be stale);
 *  - **timer**: the knob is above 0 and a period has passed since the last
 *    reconcile. The period counts from agent-service's own `lastReconciledAt`,
 *    so a restart of this service, a press of the button, or a reconcile on
 *    start all reset it, and the same period is never reconciled twice.
 *
 * With the knob at 0 only the start rule can fire.
 */
export function reconcileDue(status: CopyStatus, now: Date, intervalMinutes: number): boolean {
  if (status.reconciling) return false;
  if (status.lastReconciledAt === null) return true;
  const last = Date.parse(status.lastReconciledAt);
  const started = Date.parse(status.startedAt);
  // An unreadable timestamp is not evidence that the copy is fresh.
  if (Number.isNaN(last) || Number.isNaN(started)) return true;
  if (last < started) return true;
  return intervalMinutes > 0 && now.getTime() - last >= intervalMinutes * 60_000;
}

const isAbsent = (err: unknown): boolean => err instanceof UpstreamCallError && err.status === 404;

export interface CopyReconcilerDeps {
  clients: Pick<GameClients, "getCopyStatus" | "reconcileCopy">;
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

  private async tick(): Promise<void> {
    const { clients, knobs, clock } = this.deps;
    try {
      const status = await clients.getCopyStatus();
      if (this.isStopped()) return;
      const minutes = (await knobs.getValues())["reconcile.intervalMinutes"];
      if (this.isStopped()) return;
      if (!reconcileDue(status, clock.now(), minutes)) {
        this.failing = false;
        return;
      }
      await clients.reconcileCopy();
      this.failing = false;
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
