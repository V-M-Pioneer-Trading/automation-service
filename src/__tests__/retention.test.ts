import type { Pool } from "pg";
import { MARKET_ACTIVE_USE_LOOKBACK_MS, PROFIT_TREND_WINDOW_MS } from "../anomaly";
import { MAX_DIGEST_WINDOW_MINUTES } from "../controllers/observability.controller";
import { createPool, migrate } from "../db";
import { EventLog, MAX_EVENT_PAGE } from "../eventLog";
import { KNOB_DEFINITIONS, KnobClassForbiddenError, KnobOutOfRangeError, KnobRepo } from "../knobs";
import { MAX_ROLLUP_PAGE, MetricsRepo } from "../metrics";
import { parseArgs } from "../replay";
import { RetentionScheduler } from "../retentionScheduler";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { makeFlakyPool } from "../testSupport/flakyPool";
import { resetDatabase } from "../testSupport/resetDatabase";

/**
 * meta#42: `event_log` and `metrics_rollup` used to grow forever. A background
 * loop now deletes rows older than the retention knobs, one bounded batch per
 * table per tick, and never anything a reader still looks at.
 */

const NOW = new Date("2026-06-01T00:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const knob = (name: string) => {
  const def = KNOB_DEFINITIONS.find((d) => d.name === name);
  if (def === undefined) throw new Error(`no knob ${name}`);
  return def;
};

describe("retention pruning (meta#42)", () => {
  let pool: Pool;
  let clock: FakeClock;
  let logs: string[];

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await resetDatabase(pool);
    clock = new FakeClock(NOW);
    logs = [];
  });

  const pruner = (opts: { pool?: Pool; batchSize?: number } = {}) => {
    const p = opts.pool ?? pool;
    return new RetentionScheduler({
      events: new EventLog(p, clock),
      metrics: new MetricsRepo(p, clock),
      knobs: new KnobRepo(p),
      clock,
      intervalMs: HOUR,
      batchSize: opts.batchSize,
      log: (line) => logs.push(line),
    });
  };

  const insertEvent = (at: Date, type = "mining_extract", detail: Record<string, unknown> = {}) =>
    pool.query("INSERT INTO event_log (occurred_at, type, detail) VALUES ($1, $2, $3)", [at, type, detail]);
  /** `n` filler events, one a second going back from `at`, so the newest page is full and older rows are fair game. */
  const insertRecentEvents = (n: number, at = ago(DAY)) =>
    pool.query(
      "INSERT INTO event_log (occurred_at, type, detail) SELECT $1::timestamptz - make_interval(secs => g), 'mining_extract', '{}' FROM generate_series(1, $2::int) g",
      [at, n]
    );
  const insertRollup = (windowEnd: Date, creditsPerHour = 100) =>
    pool.query(
      `INSERT INTO metrics_rollup (window_start, window_end, computed_at, credits_per_hour, extraction_units, error_rate)
       VALUES ($1, $2, $2, $3, 0, 0)`,
      [new Date(windowEnd.getTime() - MINUTE), windowEnd, creditsPerHour]
    );
  /** One rollup a minute going back from `at`. */
  const insertRecentRollups = (n: number, at = ago(HOUR)) =>
    pool.query(
      `INSERT INTO metrics_rollup (window_start, window_end, computed_at, credits_per_hour, extraction_units, error_rate)
       SELECT e - interval '1 minute', e, e, 100, 0, 0
       FROM (SELECT $1::timestamptz - make_interval(mins => g) AS e FROM generate_series(1, $2::int) g) w`,
      [at, n]
    );
  const count = async (table: "event_log" | "metrics_rollup") =>
    Number((await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);
  const oldest = async (table: "event_log" | "metrics_rollup") => {
    const column = table === "event_log" ? "occurred_at" : "window_end";
    return (await pool.query<{ t: Date }>(`SELECT min(${column}) AS t FROM ${table}`)).rows[0].t.getTime();
  };

  describe("event_log", () => {
    it("deletes events older than retention.eventLogDays and keeps the one exactly at the cutoff", async () => {
      const cutoff = ago(knob("retention.eventLogDays").default * DAY);
      await insertRecentEvents(MAX_EVENT_PAGE);
      await insertEvent(new Date(cutoff.getTime() - 1));
      await insertEvent(cutoff);

      await pruner().forceTick();

      expect(await count("event_log")).toBe(MAX_EVENT_PAGE + 1);
      expect(await oldest("event_log")).toBe(cutoff.getTime());
    });

    it("follows the knob: a shorter retention cuts closer", async () => {
      await new KnobRepo(pool).set("retention.eventLogDays", 10);
      await insertRecentEvents(MAX_EVENT_PAGE);
      await insertEvent(ago(11 * DAY));
      await insertEvent(ago(9 * DAY));

      await pruner().forceTick();

      expect(await count("event_log")).toBe(MAX_EVENT_PAGE + 1);
      expect(await oldest("event_log")).toBe(ago(9 * DAY).getTime());
    });

    it("deletes at most one batch per tick, oldest first, and finishes the backlog over later ticks", async () => {
      await insertRecentEvents(MAX_EVENT_PAGE);
      for (let d = 40; d < 47; d++) await insertEvent(ago(d * DAY));
      const p = pruner({ batchSize: 3 });

      await p.forceTick();
      expect(await count("event_log")).toBe(MAX_EVENT_PAGE + 4);
      expect(await oldest("event_log")).toBe(ago(43 * DAY).getTime());

      await p.forceTick();
      expect(await count("event_log")).toBe(MAX_EVENT_PAGE + 1);

      await p.forceTick();
      expect(await count("event_log")).toBe(MAX_EVENT_PAGE);

      // Idempotent: nothing left to take, and another run takes nothing.
      await p.forceTick();
      expect(await count("event_log")).toBe(MAX_EVENT_PAGE);
    });

    it("never deletes the newest page, however old: a fleet left disarmed still shows its last events", async () => {
      await insertRecentEvents(10, ago(400 * DAY));
      const events = new EventLog(pool, clock);
      const before = await events.list(MAX_EVENT_PAGE);

      await pruner().forceTick();

      expect(await events.list(MAX_EVENT_PAGE)).toEqual(before);
    });

    it("leaves every reader its full window: the digest's week, the checks' windows and the latest-before questions", async () => {
      const events = new EventLog(pool, clock);
      // Armed 60 days ago and never touched since; the balance was last read
      // 45 days ago, then snapshotting resumed inside the credits_flat window.
      await insertEvent(ago(90 * DAY), "agent_credits_snapshot", { credits: 1 });
      await insertEvent(ago(60 * DAY), "armed");
      await insertEvent(ago(45 * DAY), "agent_credits_snapshot", { credits: 500 });
      await insertEvent(ago(HOUR), "agent_credits_snapshot", { credits: 900 });
      await insertEvent(ago(6 * DAY), "mining_task_failed");
      await insertEvent(ago(2 * HOUR), "mining_market_selected", { marketsChecked: ["X1-M1"] });
      await insertEvent(ago(2 * HOUR), "mining_sell", { totalPrice: 50 });
      await insertRecentEvents(MAX_EVENT_PAGE, ago(2 * DAY));
      for (let d = 31; d < 40; d++) await insertEvent(ago(d * DAY)); // what should go

      const longestWindow = Math.max(...KNOB_DEFINITIONS.filter((d) => d.class === "alert" && d.name.startsWith("anomaly.") && d.name.endsWith("Minutes")).map((d) => d.max * MINUTE));
      const ask = async () => ({
        digest: await events.listSince(ago(MAX_DIGEST_WINDOW_MINUTES * MINUTE), MAX_EVENT_PAGE * 2),
        lifecycle: await events.lastLifecycleTransitionAt(),
        // The value moves (the oldest snapshot goes); what credits_flat asks of it must not.
        firstSnapshotBeforeWindow: ((await events.firstCreditsSnapshotAt())?.getTime() ?? Infinity) <= ago(48 * HOUR).getTime(),
        creditsFlatBaseline: await events.creditsAt(ago(knob("anomaly.creditsFlatWindowHours").max * HOUR)),
        creditsNow: await events.creditsAt(NOW),
        earnings: await events.earningsBetween(ago(longestWindow), NOW),
        outcomes: await events.taskOutcomesBetween(ago(longestWindow), NOW),
        markets: await events.marketsPricedSince(ago(MARKET_ACTIVE_USE_LOOKBACK_MS)),
      });
      const before = await ask();

      await pruner().forceTick();

      expect(await oldest("event_log")).toBeGreaterThan(ago(90 * DAY).getTime()); // something did go
      expect(await ask()).toEqual(before);
      expect(before.lifecycle).toEqual(ago(60 * DAY));
      expect(before.creditsFlatBaseline?.credits).toBe(500);
    });
  });

  describe("metrics_rollup", () => {
    it("deletes rollups that ended before retention.metricsRollupDays and keeps the one ending exactly at the cutoff", async () => {
      const cutoff = ago(knob("retention.metricsRollupDays").default * DAY);
      await insertRecentRollups(MAX_ROLLUP_PAGE);
      await insertRollup(new Date(cutoff.getTime() - 1));
      await insertRollup(cutoff);

      await pruner().forceTick();

      expect(await count("metrics_rollup")).toBe(MAX_ROLLUP_PAGE + 1);
      expect(await oldest("metrics_rollup")).toBe(cutoff.getTime());
    });

    it("deletes at most one batch per tick", async () => {
      await insertRecentRollups(MAX_ROLLUP_PAGE);
      for (let d = 100; d < 105; d++) await insertRollup(ago(d * DAY));
      const p = pruner({ batchSize: 2 });

      await p.forceTick();
      expect(await count("metrics_rollup")).toBe(MAX_ROLLUP_PAGE + 3);
      await p.forceTick();
      await p.forceTick();
      expect(await count("metrics_rollup")).toBe(MAX_ROLLUP_PAGE);
    });

    it("leaves the profit-drop window, the newest page and the restart point intact", async () => {
      await new KnobRepo(pool).set("retention.metricsRollupDays", 1);
      const metrics = new MetricsRepo(pool, clock);
      await insertRecentRollups(MAX_ROLLUP_PAGE + 400, NOW); // ~10h of minutes
      for (let d = 2; d < 6; d++) await insertRollup(ago(d * DAY));
      const ask = async () => ({
        trend: await metrics.latestAgainstTrailingAverage(NOW, PROFIT_TREND_WINDOW_MS),
        page: await metrics.list(MAX_ROLLUP_PAGE),
        latest: await metrics.latestWindowEnd(),
      });
      const before = await ask();

      await pruner().forceTick();

      expect(await count("metrics_rollup")).toBe(MAX_ROLLUP_PAGE + 400);
      expect(await ask()).toEqual(before);
    });

    it("never deletes the newest page, however old", async () => {
      await insertRecentRollups(5, ago(400 * DAY));

      await pruner().forceTick();

      expect(await count("metrics_rollup")).toBe(5);
    });
  });

  describe("the knobs' floors", () => {
    it("refuses a retention below the longest window its table is read over", async () => {
      const knobs = new KnobRepo(pool);
      await expect(knobs.set("retention.eventLogDays", knob("retention.eventLogDays").min - 1)).rejects.toThrow(KnobOutOfRangeError);
      await expect(knobs.set("retention.metricsRollupDays", 0.5)).rejects.toThrow(KnobOutOfRangeError);
      await expect(knobs.set("retention.eventLogDays", knob("retention.eventLogDays").min)).resolves.toBeDefined();
    });

    it("puts event_log's floor behind every window read from it", () => {
      const floorMs = knob("retention.eventLogDays").min * DAY;
      const windows: Record<string, number> = {
        "digest windowMinutes": MAX_DIGEST_WINDOW_MINUTES * MINUTE,
        "market_stale lookback": MARKET_ACTIVE_USE_LOOKBACK_MS,
        "replay --since default": parseArgs([]).sinceMs,
        "anomaly.creditsFlatWindowHours": knob("anomaly.creditsFlatWindowHours").max * HOUR,
        "anomaly.noEarningsMinutes": knob("anomaly.noEarningsMinutes").max * MINUTE,
        "anomaly.errorRateWindowMinutes": knob("anomaly.errorRateWindowMinutes").max * MINUTE,
        "anomaly.dedupeCooldownMinutes": knob("anomaly.dedupeCooldownMinutes").max * MINUTE,
      };
      for (const [reader, ms] of Object.entries(windows)) expect({ reader, covered: floorMs >= ms }).toEqual({ reader, covered: true });
    });

    it("puts metrics_rollup's floor behind the profit-drop window", () => {
      expect(knob("retention.metricsRollupDays").min * DAY).toBeGreaterThanOrEqual(PROFIT_TREND_WINDOW_MS);
    });

    it("keeps retention out of the AI supervisor's reach: a policy-only caller cannot shorten it", async () => {
      await expect(new KnobRepo(pool).set("retention.eventLogDays", 7, ["policy"])).rejects.toThrow(KnobClassForbiddenError);
    });
  });

  describe("failure", () => {
    it("logs a failed prune, throws nothing at the caller, and catches up on the next tick", async () => {
      await insertRecentEvents(MAX_EVENT_PAGE);
      await insertEvent(ago(100 * DAY));
      const p = pruner({ pool: makeFlakyPool(pool, (sql) => sql.includes("DELETE FROM event_log")) });

      await expect(p.forceTick()).resolves.toBeUndefined();
      expect(logs).toEqual(["automation-service: retention prune failed, retrying next tick"]);
      expect(await count("event_log")).toBe(MAX_EVENT_PAGE + 1);

      await p.forceTick();
      expect(await count("event_log")).toBe(MAX_EVENT_PAGE);
    });
  });
});
