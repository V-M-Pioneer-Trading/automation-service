import type { Pool } from "pg";
import { MARKET_ACTIVE_USE_LOOKBACK_MS, PROFIT_TREND_WINDOW_MS } from "../anomaly";
import { MAX_DIGEST_WINDOW_MINUTES } from "../controllers/observability.controller";
import { createPool, migrate } from "../db";
import { EventLog, MAX_EVENT_PAGE, pruneEventsStatement } from "../eventLog";
import { KNOB_DEFINITIONS } from "../knobs";
import { MAX_ROLLUP_PAGE, MetricsRepo, pruneRollupsStatement } from "../metrics";
import { parseArgs } from "../replay";
import { ObservationRepo, pruneFlightsStatement } from "../observations";
import { RETENTION_DAYS, RetentionScheduler } from "../retentionScheduler";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { makeFlakyPool } from "../testSupport/flakyPool";
import { resetDatabase } from "../testSupport/resetDatabase";

/**
 * meta#42: `event_log` and `metrics_rollup` used to grow forever. A background
 * loop now deletes rows older than `RETENTION_DAYS`, one bounded batch per
 * table per tick, and never anything a reader still looks at.
 */

const NOW = new Date("2026-06-01T00:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const CUTOFF = ago(RETENTION_DAYS * DAY);
const knobMax = (name: string) => {
  const def = KNOB_DEFINITIONS.find((d) => d.name === name);
  if (def === undefined) throw new Error(`no knob ${name}`);
  return def.max;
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
      observations: new ObservationRepo(p, clock),
      clock,
      intervalMs: HOUR,
      batchSize: opts.batchSize,
      log: (line) => logs.push(line),
    });
  };

  const insertEvent = (at: Date, type = "mining_extract", detail: Record<string, unknown> = {}) =>
    pool.query("INSERT INTO event_log (occurred_at, type, detail) VALUES ($1, $2, $3)", [at, type, detail]);
  /** `n` filler events, one a second going back from `at`. */
  const insertEvents = (n: number, at = ago(DAY)) =>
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
  const insertRollups = (n: number, at = ago(HOUR)) =>
    pool.query(
      `INSERT INTO metrics_rollup (window_start, window_end, computed_at, credits_per_hour, extraction_units, error_rate)
       SELECT e - interval '1 minute', e, e, 100, 0, 0
       FROM (SELECT $1::timestamptz - make_interval(mins => g) AS e FROM generate_series(1, $2::int) g) w`,
      [at, n]
    );
  /** `n` flights, one a second going back from `at`. */
  const insertFlights = (n: number, at: Date) =>
    pool.query(
      `INSERT INTO flight_observation (observed_at, ship_symbol, destination_waypoint)
       SELECT $1::timestamptz - make_interval(secs => g), 'S-1', 'X1-A' FROM generate_series(0, $2::int - 1) g`,
      [at, n]
    );
  const flightTimes = async () =>
    (await pool.query<{ t: Date }>("SELECT observed_at AS t FROM flight_observation ORDER BY t")).rows.map((r) => r.t.getTime());
  const count = async (table: "event_log" | "metrics_rollup") =>
    Number((await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);
  const oldest = async (table: "event_log" | "metrics_rollup") => {
    const column = table === "event_log" ? "occurred_at" : "window_end";
    return (await pool.query<{ t: Date }>(`SELECT min(${column}) AS t FROM ${table}`)).rows[0].t.getTime();
  };

  it("keeps RETENTION_DAYS behind every window either table is read over", () => {
    const retentionMs = RETENTION_DAYS * DAY;
    const windows: Record<string, number> = {
      "digest windowMinutes max": MAX_DIGEST_WINDOW_MINUTES * MINUTE,
      "market_stale lookback": MARKET_ACTIVE_USE_LOOKBACK_MS,
      "profit_drop trailing window": PROFIT_TREND_WINDOW_MS,
      "replay --since default": parseArgs([]).sinceMs,
      "anomaly.creditsFlatWindowHours max": knobMax("anomaly.creditsFlatWindowHours") * HOUR,
      "anomaly.noEarningsMinutes max": knobMax("anomaly.noEarningsMinutes") * MINUTE,
      "anomaly.errorRateWindowMinutes max": knobMax("anomaly.errorRateWindowMinutes") * MINUTE,
      "anomaly.dedupeCooldownMinutes max": knobMax("anomaly.dedupeCooldownMinutes") * MINUTE,
    };
    for (const [reader, ms] of Object.entries(windows)) expect({ reader, covered: retentionMs >= ms }).toEqual({ reader, covered: true });
  });

  describe("event_log", () => {
    it("deletes events older than RETENTION_DAYS and keeps the one exactly at the cutoff", async () => {
      await insertEvents(MAX_EVENT_PAGE);
      await insertEvent(new Date(CUTOFF.getTime() - 1));
      await insertEvent(CUTOFF);

      await pruner().forceTick();

      expect(await count("event_log")).toBe(MAX_EVENT_PAGE + 1);
      expect(await oldest("event_log")).toBe(CUTOFF.getTime());
    });

    it("deletes at most one batch per tick, oldest first, and finishes the backlog over later ticks", async () => {
      await insertEvents(MAX_EVENT_PAGE);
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
      await insertEvents(10, ago(400 * DAY));
      const events = new EventLog(pool, clock);
      const before = await events.list(MAX_EVENT_PAGE);

      await pruner().forceTick();

      expect(await events.list(MAX_EVENT_PAGE)).toEqual(before);
    });

    it("keeps exactly the newest MAX_EVENT_PAGE when every row is past the cutoff", async () => {
      await insertEvents(MAX_EVENT_PAGE + 3, ago(400 * DAY));

      await pruner().forceTick();

      expect(MAX_EVENT_PAGE).toBe(1000);
      expect(await count("event_log")).toBe(MAX_EVENT_PAGE);
      expect(await oldest("event_log")).toBe(ago(400 * DAY).getTime() - MAX_EVENT_PAGE * 1000);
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
      await insertEvents(MAX_EVENT_PAGE, ago(2 * DAY));
      for (let d = 31; d < 40; d++) await insertEvent(ago(d * DAY)); // what should go

      const ask = async () => ({
        digest: await events.listSince(ago(MAX_DIGEST_WINDOW_MINUTES * MINUTE), MAX_EVENT_PAGE * 2),
        lifecycle: await events.lastLifecycleTransitionAt(),
        // The value moves (the oldest snapshot goes); what credits_flat asks of it must not.
        firstSnapshotBeforeWindow: ((await events.firstCreditsSnapshotAt())?.getTime() ?? Infinity) <= ago(48 * HOUR).getTime(),
        creditsFlatBaseline: await events.creditsAt(ago(knobMax("anomaly.creditsFlatWindowHours") * HOUR)),
        creditsNow: await events.creditsAt(NOW),
        earnings: await events.earningsBetween(ago(DAY), NOW),
        outcomes: await events.taskOutcomesBetween(ago(DAY), NOW),
        markets: await events.marketsPricedSince(ago(MARKET_ACTIVE_USE_LOOKBACK_MS)),
      });
      const before = await ask();

      await pruner().forceTick();

      expect(await count("event_log")).toBe(MAX_EVENT_PAGE + 7 - 1); // the 9 old filler rows and the 90-day snapshot went
      expect(await ask()).toEqual(before);
      expect(before.lifecycle).toEqual(ago(60 * DAY));
      expect(before.creditsFlatBaseline?.credits).toBe(500);
    });
  });

  describe("metrics_rollup", () => {
    it("deletes rollups that ended before RETENTION_DAYS and keeps the one ending exactly at the cutoff", async () => {
      await insertRollups(MAX_ROLLUP_PAGE);
      await insertRollup(new Date(CUTOFF.getTime() - 1));
      await insertRollup(CUTOFF);

      await pruner().forceTick();

      expect(await count("metrics_rollup")).toBe(MAX_ROLLUP_PAGE + 1);
      expect(await oldest("metrics_rollup")).toBe(CUTOFF.getTime());
    });

    it("deletes at most one batch per tick", async () => {
      await insertRollups(MAX_ROLLUP_PAGE);
      for (let d = 100; d < 105; d++) await insertRollup(ago(d * DAY));
      const p = pruner({ batchSize: 2 });

      await p.forceTick();
      expect(await count("metrics_rollup")).toBe(MAX_ROLLUP_PAGE + 3);
      await p.forceTick();
      await p.forceTick();
      expect(await count("metrics_rollup")).toBe(MAX_ROLLUP_PAGE);
    });

    it("leaves the profit-drop window, the newest page and the restart point intact", async () => {
      const metrics = new MetricsRepo(pool, clock);
      await insertRollups(MAX_ROLLUP_PAGE + 400, NOW); // ~10h of minutes
      for (let d = 31; d < 35; d++) await insertRollup(ago(d * DAY));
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

    it("keeps exactly the newest MAX_ROLLUP_PAGE when every rollup is past the cutoff", async () => {
      await insertRollups(MAX_ROLLUP_PAGE + 5, ago(400 * DAY));

      await pruner().forceTick();

      expect(MAX_ROLLUP_PAGE).toBe(200);
      expect(await count("metrics_rollup")).toBe(MAX_ROLLUP_PAGE);
      expect(await oldest("metrics_rollup")).toBe(ago(400 * DAY).getTime() - MAX_ROLLUP_PAGE * MINUTE);
    });
  });

  describe("flight_observation (meta#392)", () => {
    it("deletes flights older than RETENTION_DAYS in batches, oldest first, and keeps none back for a page", async () => {
      for (const at of [ago(40 * DAY), ago(35 * DAY), new Date(CUTOFF.getTime() - 1), CUTOFF]) await insertFlights(1, at);
      const p = pruner({ batchSize: 2 });

      await p.forceTick();
      expect(await flightTimes()).toEqual([CUTOFF.getTime() - 1, CUTOFF.getTime()]);
      await p.forceTick();
      expect(await flightTimes()).toEqual([CUTOFF.getTime()]);
    });

    it("is pruned in a tick whose event prune fails, and its own failure is only logged", async () => {
      await insertFlights(1, ago(100 * DAY));
      await pruner({ pool: makeFlakyPool(pool, (sql) => sql.includes("DELETE FROM event_log")) }).forceTick();
      expect(await flightTimes()).toEqual([]);

      logs = [];
      await insertFlights(1, ago(100 * DAY));
      await pruner({ pool: makeFlakyPool(pool, (sql) => sql.includes("DELETE FROM flight_observation")) }).forceTick();
      expect(logs).toEqual(["automation-service: flight_observation retention prune failed, retrying next tick"]);
      expect(await flightTimes()).toHaveLength(1);
    });
  });

  describe("failure", () => {
    it("logs a failed prune, throws nothing at the caller, and catches up on the next tick", async () => {
      await insertEvents(MAX_EVENT_PAGE);
      await insertEvent(ago(100 * DAY));
      const p = pruner({ pool: makeFlakyPool(pool, (sql) => sql.includes("DELETE FROM event_log")) });

      await expect(p.forceTick()).resolves.toBeUndefined();
      expect(logs).toEqual(["automation-service: event_log retention prune failed, retrying next tick"]);
      expect(await count("event_log")).toBe(MAX_EVENT_PAGE + 1);

      await p.forceTick();
      expect(await count("event_log")).toBe(MAX_EVENT_PAGE);
    });

    it("prunes the rollups in the same tick the event prune fails, and the other way round", async () => {
      await insertEvents(MAX_EVENT_PAGE);
      await insertEvent(ago(100 * DAY));
      await insertRollups(MAX_ROLLUP_PAGE);
      await insertRollup(ago(100 * DAY));

      await pruner({ pool: makeFlakyPool(pool, (sql) => sql.includes("DELETE FROM event_log")) }).forceTick();
      expect(await count("metrics_rollup")).toBe(MAX_ROLLUP_PAGE);
      expect(await count("event_log")).toBe(MAX_EVENT_PAGE + 1);

      await insertRollup(ago(100 * DAY));
      await pruner({ pool: makeFlakyPool(pool, (sql) => sql.includes("DELETE FROM metrics_rollup")) }).forceTick();
      expect(await count("event_log")).toBe(MAX_EVENT_PAGE);
      expect(await count("metrics_rollup")).toBe(MAX_ROLLUP_PAGE + 1);

      expect(logs).toEqual([
        "automation-service: event_log retention prune failed, retrying next tick",
        "automation-service: metrics_rollup retention prune failed, retrying next tick",
      ]);
    });
  });

  /**
   * Once the backlog is gone a tick should read almost nothing, which needs the
   * time predicates to be index conditions rather than filters. Seq scans are
   * switched off for the plan so a small table still shows whether the
   * predicate *can* use the index: a non-indexable one plans as a Seq Scan or
   * as an index scan with a Filter and no Index Cond on the time column.
   */
  describe("query plans", () => {
    const explain = async (statement: { text: string; values: unknown[] }) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL enable_seqscan = off");
        const { rows } = await client.query<{ "QUERY PLAN": string }>({ text: `EXPLAIN ${statement.text}`, values: statement.values });
        return rows.map((r) => r["QUERY PLAN"]);
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    };

    it("the event_log delete reaches old rows and kept rows through index conditions", async () => {
      await insertEvents(4000, ago(60 * DAY));
      for (let d = 31; d < 40; d++) await insertEvent(ago(d * DAY), "agent_credits_snapshot", { credits: d });
      await insertEvents(MAX_EVENT_PAGE);
      await pool.query("ANALYZE event_log");

      const plan = await explain(pruneEventsStatement(CUTOFF, 5000));
      console.log(`EXPLAIN event_log prune:\n${plan.join("\n")}`);

      // The outer delete probes the primary key for the batch ids; a join here would read the whole table every tick.
      expect(plan.some((l) => l.includes("Index Cond: (id = ANY"))).toBe(true);
      // batch: the time cutoff, on (occurred_at DESC, id DESC).
      expect(plan.some((l) => l.includes("Index Cond: (occurred_at < "))).toBe(true);
      // kept: one probe per type, on (type, occurred_at).
      expect(plan.some((l) => l.includes("event_log_type_occurred_at_idx"))).toBe(true);
      expect(plan.some((l) => /Index Cond: .*\(type = t\.type\).*\(occurred_at < /.test(l))).toBe(true);
    });

    it("the flight_observation delete reaches old rows through an index condition", async () => {
      await insertFlights(4000, ago(60 * DAY));
      await insertFlights(4000, ago(DAY));
      await pool.query("ANALYZE flight_observation");

      const plan = await explain(pruneFlightsStatement(CUTOFF, 5000));
      console.log(`EXPLAIN flight_observation prune:\n${plan.join("\n")}`);

      expect(plan.some((l) => l.includes("Index Cond: (id = ANY"))).toBe(true);
      expect(plan.some((l) => l.includes("Index Cond: (observed_at < "))).toBe(true);
    });

    it("the metrics_rollup delete reaches old rows through an index condition", async () => {
      await insertRollups(4000, ago(60 * DAY));
      await insertRollups(MAX_ROLLUP_PAGE);
      await pool.query("ANALYZE metrics_rollup");

      const plan = await explain(pruneRollupsStatement(CUTOFF, 5000));
      console.log(`EXPLAIN metrics_rollup prune:\n${plan.join("\n")}`);

      expect(plan.some((l) => l.includes("Index Cond: (id = ANY"))).toBe(true);
      expect(plan.some((l) => l.includes("Index Cond: (window_end < "))).toBe(true);
    });
  });
});
