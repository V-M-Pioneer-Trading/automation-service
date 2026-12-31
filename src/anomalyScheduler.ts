import { SHIP_CONDITION_ANOMALY, type Anomaly, type AnomalyCandidate, type AnomalyChecker, type AnomalyRepo } from "./anomaly";
import type { AutopilotState } from "./autopilotState";
import type { Clock } from "./clock";
import type { EventLog } from "./eventLog";
import type { CopyDifferenceSource } from "./copyDifferences";
import { logFailure } from "./failureDetail";
import type { UnlabelledClients } from "./gameClients";
import { IntervalLoop } from "./intervalLoop";
import type { KnobRepo, KnobValues } from "./knobs";
import type { ShipTaskRepo } from "./shipTaskRepo";
import type { WebhookDelivery, WebhookFormat } from "./webhookDelivery";

export interface AnomalyConfig {
  intervalMs: number;
  /**
   * Where to page when an anomaly fires. **Optional**, and detection does not
   * depend on it: with no URL the checks still run, anomalies are still
   * recorded, and `/anomalies/digest` still serves them — only the outbound
   * page is skipped.
   *
   * This used to be required, which quietly coupled *detecting* a problem to
   * *having somewhere to send it*. The consequence was that the whole
   * subsystem sat switched off in production for want of a consumer: no
   * checks, no digest, and therefore no context for the AI supervisor either.
   * An operator reading the digest is a perfectly good audience on its own.
   */
  webhookUrl?: string | null;
  /** Body shape for `webhookUrl` (#47); `generic` when omitted. */
  webhookFormat?: WebhookFormat;
  /** The chat for the `telegram` format; required with it, refused without it. */
  telegramChatId?: string | null;
}

/**
 * How many *rounds* of delivery an anomaly is worth in total — one per tick
 * that tries it, which is what `anomaly.delivery_attempts` counts.
 *
 * A round is not one HTTP request: `WebhookDelivery.deliver` retries with
 * backoff inside a single call (three attempts by default) and the counter is
 * incremented once for the whole call. So the real ceiling on POSTs is this
 * number times that one, and both have to be read together to know what a
 * dead webhook actually costs.
 *
 * The first round runs in the tick that records the anomaly; the rest are
 * spread over later ticks by `redeliverMissed`, so a webhook that comes back
 * within a few minutes still gets the page.
 */
const MAX_DELIVERY_ROUNDS = 12;
/** Oldest undelivered anomalies retried per tick, so a backlog can't stall the checks. */
const REDELIVERY_BATCH = 5;
/**
 * How old an undelivered anomaly may be and still be redelivered (#47 review).
 *
 * Without a webhook nothing is ever delivered and the attempt counter is
 * deliberately left at 0 (see `attemptDelivery`), so a deployment that ran
 * for weeks without one holds its whole history as "undelivered, budget
 * left". Configuring a webhook then paged all of it, oldest first, five a
 * tick: a flood of stale alerts, with the page that mattered (a fresh
 * `autopilot_resumed_in_shadow` from the restart that picked up the URL)
 * queued behind it. A missed page is worth sending while it is news; after
 * that the digest is where it lives.
 *
 * At least an hour, and at least twice the time MAX_DELIVERY_ROUNDS ticks take
 * at the configured interval, so a webhook that was merely down still gets
 * every round it is owed whatever ANOMALY_INTERVAL_MS is (a 429 that ends a
 * tick's batch early can still stretch that, which the factor of two absorbs
 * in the common case).
 */
export const MIN_REDELIVERY_WINDOW_MS = 60 * 60 * 1000;

export const redeliveryWindowMs = (intervalMs: number): number =>
  Math.max(MIN_REDELIVERY_WINDOW_MS, MAX_DELIVERY_ROUNDS * intervalMs * 2);

export interface AnomalySchedulerDeps {
  state: AutopilotState;
  repo: AnomalyRepo;
  checker: AnomalyChecker;
  /** Null when no webhook is configured — anomalies are recorded and served, never posted. */
  webhook: WebhookDelivery | null;
  events: EventLog;
  clock: Clock;
  knobs: KnobRepo;
  tasks: ShipTaskRepo;
  /** Null without game clients — the per-ship checks then have no fleet to read. */
  gameClients: UnlabelledClients | null;
  intervalMs: number;
  /**
   * Fleet replan (meta#13): a newly-recorded (non-suppressed) anomaly is one of
   * the trigger sources for a replan. Optional so anomaly-only deployments
   * don't need a no-op wired in.
   */
  onAnomalyRecorded?: () => void;
  /** What agent-service's reconcile found differing in the stored copy (meta#297); absent without game clients. */
  copyDifferences?: CopyDifferenceSource;
}

/**
 * Runs the health checks on a fixed interval, independent of autopilot
 * arm/pause/abort (the checks themselves gate on live/armed where that's the
 * relevant condition — e.g. ship-idle only means something while mining is
 * actually supposed to be happening). Each detected anomaly is persisted
 * before its webhook delivery is attempted, and repeat firings of the same
 * underlying condition are suppressed for a knob-tunable cooldown instead of
 * paging the webhook every tick a problem remains open.
 */
export class AnomalyScheduler {
  private readonly loop: IntervalLoop;
  /**
   * Aborted by stop(), handed to every delivery: a round in a backoff or
   * Retry-After sleep must not hold a shutdown past its deadline. Replaced on
   * start() so a restarted scheduler delivers again.
   */
  private stopSignal = new AbortController();

  constructor(private readonly deps: AnomalySchedulerDeps) {
    // The fleet loop has always had an error callback; this one did not, so a
    // throwing tick was swallowed by `IntervalLoop`'s default and anomaly
    // detection stopped dead with nothing in the log to say so. The tick now
    // depends on the whole knob table through one `getValues()`, which is one
    // more way to throw, so the silence had to go.
    this.loop = new IntervalLoop(deps.intervalMs, () => this.tick(), (err) =>
      deps.events.append("mining_tick_error", {
        request: logFailure("mining_tick_error", err),
        failureKind: "internal",
        source: "anomaly",
      })
    );
  }

  start(): void {
    if (this.stopSignal.signal.aborted) this.stopSignal = new AbortController();
    this.loop.start();
  }

  stop(): Promise<void> {
    this.stopSignal.abort();
    return this.loop.stop();
  }

  /** Deterministic alternative to waiting on the real interval — see `IntervalLoop.runOnce`. */
  forceTick(): Promise<void> {
    return this.loop.runOnce();
  }

  /**
   * A call, not a property read: stop() can land at any await, and TypeScript
   * keeps a `this.loop.stopped` it saw as false narrowed to false across them.
   */
  private isStopped(): boolean {
    return this.loop.stopped;
  }

  private async tick(): Promise<void> {
    // Captured once: a start() racing an un-awaited stop() replaces the field,
    // and this tick must keep the signal it was started under, never the new one.
    const signal = this.stopSignal.signal;
    const { repo, checker, knobs, clock, onAnomalyRecorded } = this.deps;
    await this.maybeSnapshotCredits();
    // stop() may have landed during that (real, potentially slow) HTTP call —
    // a tick that was told to stop must not go on to read or write state.
    if (this.isStopped()) return;

    // One snapshot for the whole tick, the same rule `DecisionContext` enforces
    // for the planner. Nine separate reads meant an operator changing a
    // threshold mid-tick could have one alarm judged against the old value, the
    // next against the new one, and the dedupe window against a third state.
    const knobValues = await knobs.getValues();

    const fleetChecked = await checker.runFleetChecks(knobValues);
    if (this.isStopped()) return;
    const shipChecked = await this.runShipChecks(knobValues);
    if (this.isStopped()) return;
    const checked = [...fleetChecked, ...shipChecked];
    const pulled = await this.deps.copyDifferences?.pull();
    if (this.isStopped()) return;
    const candidates = [...checked, ...(pulled?.candidates ?? [])];

    const cooldownMs = knobValues["anomaly.dedupeCooldownMinutes"] * 60_000;
    const now = clock.now();
    let rateLimited = false;

    for (const candidate of candidates) {
      if (this.isStopped()) return;
      const recent = await repo.latestForKey(candidate.dedupeKey);
      if (recent !== null && now.getTime() - new Date(recent.detectedAt).getTime() < cooldownMs) continue;
      if (this.isStopped()) return; // latestForKey's await is itself a gap stop() could land in

      const anomaly = await repo.record(candidate);
      if (this.isStopped()) return; // don't attempt delivery, or request a replan, for a stop that landed mid-persist
      // A worn ship changes no ship's work (meta#527), so it asks for no replan.
      if (anomaly.type !== SHIP_CONDITION_ANOMALY) onAnomalyRecorded?.();
      // Once rate-limited, later anomalies of this tick are recorded but not
      // sent; redelivery picks them up on a later tick.
      if (!rateLimited) rateLimited = await this.attemptDelivery(anomaly, signal);
    }

    // Past every pulled row, deduped or not; skipped by a stop above, so a
    // row not yet handled is pulled again rather than lost.
    await pulled?.commit();

    if (!rateLimited) await this.redeliverMissed(signal);
  }

  /**
   * The per-ship checks for the stored copy (meta#198): one copy read, no game
   * call. The condition check (meta#527) takes every ship; the task checks only
   * a ship with a row, and they skip a manual one. A failed read
   * skips them for this tick only: the fleet-wide checks, the copy differences
   * and the redelivery do not depend on it.
   */
  private async runShipChecks(knobValues: KnobValues): Promise<AnomalyCandidate[]> {
    const { gameClients, tasks, checker } = this.deps;
    if (gameClients === null) return [];
    try {
      const ships = await gameClients.getShips();
      const rows = await tasks.listFor(ships.map((s) => s.symbol));
      const bySymbol = new Map(ships.map((s) => [s.symbol, s]));
      return [
        ...rows.flatMap((row) => checker.runShipChecks(row.shipSymbol, row, knobValues, bySymbol.get(row.shipSymbol))),
        ...ships.flatMap((ship) => checker.checkShipCondition(ship, knobValues) ?? []),
      ];
    } catch {
      return [];
    }
  }

  /**
   * Re-sends anomalies that were recorded but never delivered.
   *
   * The first round failing used to be the end of it: the row stayed
   * undelivered forever, and dedupe meant no later firing of the same
   * condition would replace the missed page — so a webhook that was down for a
   * minute lost the alert permanently, while the record sat safely in Postgres
   * looking like nothing was wrong. Each later tick now retries a few of the
   * oldest, within `MAX_DELIVERY_ROUNDS`, so a recovered webhook receives what
   * it missed instead of never hearing about it.
   */
  private async redeliverMissed(signal: AbortSignal): Promise<void> {
    const { repo, webhook } = this.deps;
    // Nothing to redeliver to. Skipping the query as well as the post keeps a
    // webhook-less deployment from paying for a backlog it can never drain.
    if (webhook === null) return;
    const since = new Date(this.deps.clock.now().getTime() - redeliveryWindowMs(this.deps.intervalMs));
    const pending = await repo.listUndelivered(MAX_DELIVERY_ROUNDS, REDELIVERY_BATCH, since);
    for (const anomaly of pending) {
      if (this.isStopped()) return;
      // The chat service is rate-limiting us: the rest waits for the next tick.
      if (await this.attemptDelivery(anomaly, signal)) return;
    }
  }

  /** Returns true when the webhook rate-limited us, so the caller sends nothing more this tick. */
  private async attemptDelivery(anomaly: Anomaly, signal: AbortSignal): Promise<boolean> {
    const { repo, webhook } = this.deps;
    // No webhook configured is not a failed delivery, so the attempt counter is
    // deliberately left alone. Incrementing it would burn the anomaly's
    // MAX_DELIVERY_ROUNDS budget against a webhook that was never asked — and
    // then, if one were configured later, everything recorded in the meantime
    // would already be past its ceiling and would never be sent.
    if (webhook === null) return false;
    const { delivered, rateLimited } = await webhook.deliver(anomaly, signal);
    if (delivered) await repo.markDelivered(anomaly.id);
    // A round cut short by stop() is not a failed round: don't spend its budget.
    // The tick's own signal, not isStopped(): a start() after an un-awaited
    // stop() clears the loop flag while this cut round is still returning.
    else if (!signal.aborted) await repo.incrementDeliveryAttempts(anomaly.id);
    return rateLimited;
  }

  /** Logs a credits snapshot while mining is actually live — the credits-flat check's only data source. */
  private async maybeSnapshotCredits(): Promise<void> {
    const { gameClients, state, events } = this.deps;
    if (gameClients === null) return;
    if (state.getStatus() !== "armed" || state.getMode() !== "live") return;
    try {
      const agent = await gameClients.getAgent();
      if (this.isStopped()) return; // a leaked in-flight tick must not persist after stop()
      await events.append("agent_credits_snapshot", { credits: agent.credits });
    } catch {
      // Upstream hiccup — skip this tick's snapshot rather than failing the whole check cycle.
    }
  }
}
