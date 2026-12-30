import type { AnomalyAcknowledgements } from "./anomalyAcknowledgement";
import type { Clock } from "./clock";
import type { EventLog } from "./eventLog";
import { IntervalLoop } from "./intervalLoop";
import type { ObservationRepo } from "./observations";

/**
 * Days of `event_log` (meta#42) and `flight_observation` (meta#392) kept. Fixed, not a knob:
 * nothing should be able to shorten the audit trail at runtime. It must stay
 * behind the longest window any reader of `event_log` looks back over (the
 * digest's 7 days today); `retention.test.ts` lists those windows and fails
 * if one outgrows it.
 */
export const RETENTION_DAYS = 30;

const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;

/**
 * Rows deleted per table per tick. One statement each, so a first run over a
 * months-long backlog is many short transactions spread over many ticks, never
 * one long one: at the 60 s default interval that is 300k rows an hour per
 * table, well ahead of what a fleet writes.
 */
export const DEFAULT_PRUNE_BATCH = 5000;

export interface RetentionSchedulerDeps {
  events: EventLog;
  observations: ObservationRepo;
  acknowledgements: AnomalyAcknowledgements;
  clock: Clock;
  intervalMs: number;
  /** Rows per table per tick; `DEFAULT_PRUNE_BATCH` unless a test wants to see batches. */
  batchSize?: number;
  /** Where a failed prune is reported. The container log in production. */
  log?: (line: string, err?: unknown) => void;
}

/**
 * Retention (meta#42): `event_log` used to grow forever.
 * Each tick deletes one bounded batch of rows older than `RETENTION_DAYS` from
 * each table. Housekeeping, not a game action: it runs whatever the
 * autopilot's status or mode (shadow included) and touches neither the game
 * nor the autopilot. What a prune may never take — the newest page of each
 * table and the rows the "latest at or before" questions need — is decided by
 * the repos that own the tables.
 *
 * `flight_observation` (meta#392) is a third table, with no rows held back.
 * `anomaly_acknowledgement` (meta#513) is a fourth: a row goes once its key has not fired for as long.
 *
 * The tables are pruned independently: a failure on one is logged and
 * does not keep the others from their batch, and the next tick tries again. It
 * runs on its own loop, so nothing on the fleet or planner path ever waits on
 * it or sees its errors. Deleting what is already gone deletes nothing, so a
 * retry or a second process repeats no work.
 */
export class RetentionScheduler {
  private readonly loop: IntervalLoop;
  private readonly batchSize: number;
  private readonly log: (line: string, err?: unknown) => void;

  constructor(private deps: RetentionSchedulerDeps) {
    this.batchSize = deps.batchSize ?? DEFAULT_PRUNE_BATCH;
    this.log =
      deps.log ??
      ((line: string, err?: unknown) => {
        console.error(line, err);
      });
    this.loop = new IntervalLoop(deps.intervalMs, () => this.tick());
  }

  start(): void {
    this.loop.start();
  }

  stop(): Promise<void> {
    return this.loop.stop();
  }

  /** Run exactly one prune, to completion — the same test seam the other loops have. */
  forceTick(): Promise<void> {
    return this.loop.runOnce();
  }

  private async tick(): Promise<void> {
    const cutoff = new Date(this.deps.clock.now().getTime() - RETENTION_MS);
    const { events, observations, acknowledgements } = this.deps;
    const prunes: [string, () => Promise<number>][] = [
      ["event_log", () => events.pruneBefore(cutoff, this.batchSize)],
      ["flight_observation", () => observations.pruneFlightsBefore(cutoff, this.batchSize)],
      ["anomaly_acknowledgement", () => acknowledgements.pruneBefore(cutoff, this.batchSize)],
    ];
    for (const [table, prune] of prunes) {
      if (this.loop.stopped) return; // shutdown landed between two statements
      try {
        await prune();
      } catch (err) {
        this.log(`automation-service: ${table} retention prune failed, retrying next tick`, err);
      }
    }
  }
}
