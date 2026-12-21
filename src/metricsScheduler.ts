import type { Pool } from "pg";
import type { Clock } from "./clock";
import { DispatchLock } from "./dispatchLock";
import { IntervalLoop } from "./intervalLoop";
import type { MetricsRepo } from "./metrics";

const ROLLUP_LOCK_KEY = "metrics:rollup";

/**
 * Computes and persists one metrics rollup per tick, independent of autopilot
 * arm/pause/abort — metrics (including the error rate) are meaningful whether
 * or not the fleet is currently armed. Each rollup covers [lastWindowEnd, now);
 * resuming from the last persisted rollup after a restart means no gap and no
 * double-counted window, the same restart-resumability the rest of this
 * service already has for ship_task.
 *
 * One process rolls up at a time (meta#127): a second replica would read the
 * same `latestWindowEnd()` and write the same window again, double-counting it.
 * The loop takes the same advisory lock the dispatch loop does, under its own
 * key, and a replica that does not hold it stands by.
 */
export class MetricsScheduler {
  private readonly loop: IntervalLoop;
  private readonly lock: DispatchLock;
  private windowStart: Date | null = null;
  private standbyLogged = false;

  constructor(private repo: MetricsRepo, private clock: Clock, intervalMs: number, pool: Pool) {
    this.lock = new DispatchLock(pool, ROLLUP_LOCK_KEY);
    this.loop = new IntervalLoop(intervalMs, () => this.tick());
  }

  start(): void {
    this.loop.start();
  }

  /** Drain first, then hand the lock over: releasing mid-tick would let a standby write the same window. */
  async stop(): Promise<void> {
    await this.loop.stop();
    await this.lock.release();
    this.windowStart = null; // a later start re-reads the last persisted window
    this.standbyLogged = false;
  }

  /** Run exactly one rollup, to completion — the same test seam both other loops have. */
  forceTick(): Promise<void> {
    return this.loop.runOnce();
  }

  private async tick(): Promise<void> {
    // Before the clock or any read: a standby reads nothing and writes nothing.
    if (!(await this.lock.acquire())) {
      this.windowStart = null; // the holder moves the window on; never resume from a stale start
      if (!this.standbyLogged) {
        this.standbyLogged = true;
        console.warn("automation-service: metrics rollup standing by: another instance holds the rollup lock");
      }
      return;
    }
    this.standbyLogged = false;
    const windowEnd = this.clock.now();
    this.windowStart ??= (await this.repo.latestWindowEnd()) ?? windowEnd;
    if (windowEnd <= this.windowStart) return; // no time has elapsed yet
    if (this.loop.stopped) return; // stop() landed during the bootstrap read

    await this.repo.computeAndSave(this.windowStart, windowEnd);
    this.windowStart = windowEnd;
  }
}
