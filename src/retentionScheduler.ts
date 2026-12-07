import type { Clock } from "./clock";
import type { EventLog } from "./eventLog";
import { IntervalLoop } from "./intervalLoop";
import type { KnobRepo } from "./knobs";
import type { MetricsRepo } from "./metrics";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Rows deleted per table per tick. One statement each, so a first run over a
 * months-long backlog is many short transactions spread over many ticks, never
 * one long one: at the 60 s default interval that is 300k rows an hour per
 * table, well ahead of what a fleet writes.
 */
export const DEFAULT_PRUNE_BATCH = 5000;

export interface RetentionSchedulerDeps {
  events: EventLog;
  metrics: MetricsRepo;
  knobs: KnobRepo;
  clock: Clock;
  intervalMs: number;
  /** Rows per table per tick; `DEFAULT_PRUNE_BATCH` unless a test wants to see batches. */
  batchSize?: number;
  /** Where a failed tick is reported. The container log in production. */
  log?: (line: string, err?: unknown) => void;
}

/**
 * Retention (meta#42): `event_log` and `metrics_rollup` used to grow forever.
 * Each tick deletes one bounded batch of rows older than the
 * `retention.eventLogDays` / `retention.metricsRollupDays` knobs, read as one
 * snapshot. Housekeeping, not a game action: it runs whatever the autopilot's
 * status or mode (shadow included) and touches neither the game nor the
 * autopilot. What a prune may never take — the newest page of each table and
 * the rows the "latest at or before" questions need — is decided by the repos
 * that own the tables, and the knobs' minimums keep the cutoff behind every
 * reader's window.
 *
 * A failed tick is logged and the next one tries again: it runs on its own
 * loop, so nothing on the fleet or planner path ever waits on it or sees its
 * errors. Deleting what is already gone deletes nothing, so a retry or a
 * second process repeats no work.
 */
export class RetentionScheduler {
  private readonly loop: IntervalLoop;
  private readonly batchSize: number;

  constructor(private deps: RetentionSchedulerDeps) {
    this.batchSize = deps.batchSize ?? DEFAULT_PRUNE_BATCH;
    const log =
      deps.log ??
      ((line: string, err?: unknown) => {
        console.error(line, err);
      });
    this.loop = new IntervalLoop(
      deps.intervalMs,
      () => this.tick(),
      (err) => {
        log("automation-service: retention prune failed, retrying next tick", err);
      }
    );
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
    const knobs = await this.deps.knobs.getValues();
    const now = this.deps.clock.now().getTime();
    await this.deps.events.pruneBefore(new Date(now - knobs["retention.eventLogDays"] * DAY_MS), this.batchSize);
    if (this.loop.stopped) return; // shutdown landed between the two statements
    await this.deps.metrics.pruneBefore(new Date(now - knobs["retention.metricsRollupDays"] * DAY_MS), this.batchSize);
  }
}
