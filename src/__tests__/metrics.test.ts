import { forceMetricsTick, stopBackgroundSchedulers } from "../testSupport/appHooks";
import request from "supertest";
import type { Pool } from "pg";
import { FakeClock } from "../testSupport/fakeClock";
import { createTestApp } from "../testSupport/createTestApp";
import { createPool, migrate } from "../db";
import { resetDatabase } from "../testSupport/resetDatabase";
import { MetricsRepo } from "../metrics";
import { databaseUrl } from "../testSupport/databaseUrl";

interface ContextBody {
  rollups: { creditsPerHour: number; extractionUnits: number; errorRate: number; windowEnd: string }[];
  events: unknown[];
}

describe("automation-service metrics rollups (meta#14)", () => {
  let pool: Pool;
  let clock: FakeClock;

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await resetDatabase(pool);
    clock = new FakeClock(new Date("2026-01-01T00:00:00Z"));
  });

  let gateways: ReturnType<typeof createTestApp>[] = [];
  afterEach(async () => {
    // Otherwise a leaked MetricsScheduler keeps ticking against (and
    // polluting) the next test's freshly-truncated tables — see meta#15's
    // stopBackgroundSchedulers, added after this exact leak broke anomaly.test.ts.
    await Promise.all(gateways.map((g) => stopBackgroundSchedulers(g)));
    gateways = [];
  });

  const app = (rollupIntervalMs = 100_000) => { // never fires on its own; forceMetricsTick drives every tick
    const gateway = createTestApp(pool, clock, undefined, { rollupIntervalMs });
    gateways.push(gateway);
    return gateway;
  };

  // Seeds a zero-value rollup ending at clock.now(), so a freshly-started
  // scheduler's window boundary is exactly clock.now() on its very first tick —
  // deterministic, instead of racing that bootstrap tick against the test's
  // own clock.advance() call.
  const seedBaselineRollup = () =>
    pool.query(
      `INSERT INTO metrics_rollup (window_start, window_end, computed_at, credits_per_hour, extraction_units, error_rate)
       VALUES ($1, $1, $1, 0, 0, 0)`,
      [clock.now()]
    );

  it("has no /metrics/context route when metrics isn't configured", async () => {
    const gateway = createTestApp(pool, clock);
    const res = await request(gateway).get("/api/automation/v1/metrics/context");
    expect(res.status).toBe(404);
  });

  it("computes and persists a rollup on a schedule, driven by activity through the API", async () => {
    await seedBaselineRollup();
    await pool.query(
      `INSERT INTO event_log (occurred_at, type, detail) VALUES
        ($1, 'mining_sell', '{"totalPrice": 100}'),
        ($1, 'mining_sell', '{"totalPrice": 50}'),
        ($1, 'mining_extract', '{"units": 10}'),
        ($1, 'mining_tick_error', '{}')`,
      [clock.now()]
    );

    const gateway = app();
    clock.advance(60 * 60 * 1000); // one hour, so credits/hour reads directly off the seeded revenue

    let rollups: { creditsPerHour: number; extractionUnits: number; errorRate: number }[] = [];
    for (let t = 0; t < 50 && rollups.length < 2; t++) {
      const res = await request(gateway).get("/api/automation/v1/metrics/context");
      rollups = (res.body as ContextBody).rollups;
      if (rollups.length < 2) await forceMetricsTick(gateway);
    }
    expect(rollups.length).toBeGreaterThanOrEqual(2); // the seeded baseline + the one just computed

    const rollup = rollups[0]; // most recent first
    expect(rollup.creditsPerHour).toBe(150); // (100 + 50) revenue over exactly one hour
    expect(rollup.extractionUnits).toBe(10);
    // 4 mining_* events total (2 sell + 1 extract + 1 error), 1 of them an error.
    expect(rollup.errorRate).toBe(0.25);
  }, 10_000);

  it("returns rollups and recent events together in one bounded response", async () => {
    await seedBaselineRollup();
    await pool.query(`INSERT INTO event_log (occurred_at, type, detail) VALUES ($1, 'armed', '{}')`, [clock.now()]);

    const gateway = app();
    clock.advance(1000);

    let body: ContextBody = { rollups: [], events: [] };
    for (let t = 0; t < 50 && body.rollups.length < 2; t++) {
      const res = await request(gateway).get("/api/automation/v1/metrics/context");
      body = res.body as ContextBody;
      if (body.rollups.length < 2) await forceMetricsTick(gateway);
    }
    expect(body.rollups.length).toBeGreaterThanOrEqual(2);
    expect(body.events.length).toBeGreaterThan(0);
    expect(body.events.length).toBeLessThanOrEqual(100); // bounded, per MAX_CONTEXT_EVENT_LIMIT
  }, 10_000);

  it("resumes rollup windows from the last persisted one after a restart, instead of double-counting", async () => {
    await seedBaselineRollup();

    const firstRun = app();
    clock.advance(1000);

    let firstRollupCount = 0;
    for (let t = 0; t < 50 && firstRollupCount < 2; t++) {
      const res = await request(firstRun).get("/api/automation/v1/metrics/context");
      firstRollupCount = (res.body as ContextBody).rollups.length;
      if (firstRollupCount < 2) await forceMetricsTick(firstRun);
    }
    expect(firstRollupCount).toBeGreaterThanOrEqual(2);

    const rollupsBeforeRestart = ((await request(firstRun).get("/api/automation/v1/metrics/context")).body as ContextBody).rollups;
    const latestWindowEnd = rollupsBeforeRestart[0].windowEnd;

    // Simulated restart: the old process is gone (its lock released), a fresh app
    // instance takes over on the same DB and the same (unadvanced) clock.
    await stopBackgroundSchedulers(firstRun);
    const restarted = app();
    // Real ticks: the claim is that the restarted scheduler *ran* and computed
    // nothing because no time had elapsed, not merely that it was idle.
    for (let t = 0; t < 5; t++) await forceMetricsTick(restarted);

    const rollupsAfterRestart = ((await request(restarted).get("/api/automation/v1/metrics/context")).body as ContextBody).rollups;
    // Same rollup count and same latest window_end as before the restart — no
    // new window opened until time actually elapses, and nothing was double-counted.
    expect(rollupsAfterRestart).toHaveLength(rollupsBeforeRestart.length);
    expect(rollupsAfterRestart[0].windowEnd).toBe(latestWindowEnd);
  }, 10_000);

  describe("across replicas (meta#127)", () => {
    const windows = async () =>
      (await pool.query<{ window_start: Date; window_end: Date }>("SELECT window_start, window_end FROM metrics_rollup ORDER BY window_end"))
        .rows.map((r) => [r.window_start.getTime(), r.window_end.getTime()]);

    it("writes one rollup per window when two replicas are both due, and the standby logs once", async () => {
      await seedBaselineRollup();
      const t0 = clock.now().getTime();
      const holder = app();
      const standby = app();
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        clock.advance(1000);
        await forceMetricsTick(holder);
        await forceMetricsTick(standby);
        await forceMetricsTick(standby);
        expect(await windows()).toEqual([[t0, t0], [t0, t0 + 1000]]);
        const standbyWarnings = warn.mock.calls.filter((c) => String(c[0]).includes("metrics rollup standing by"));
        expect(standbyWarnings).toHaveLength(1);
      } finally {
        warn.mockRestore();
      }
    }, 10_000);

    it("hands over contiguously: a standby that skipped takes over from the holder's last window", async () => {
      await seedBaselineRollup();
      const t0 = clock.now().getTime();
      const holder = app();
      const standby = app();
      jest.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        clock.advance(1000);
        await forceMetricsTick(holder); // (t0, t0+1000)
        clock.advance(1000);
        await forceMetricsTick(standby); // skipped: the holder has the lock
        clock.advance(1000);
        await stopBackgroundSchedulers(holder); // releases the lock
        await forceMetricsTick(standby); // takes over from the holder's last window_end, not from t0
        expect(await windows()).toEqual([[t0, t0], [t0, t0 + 1000], [t0 + 1000, t0 + 3000]]);
      } finally {
        jest.restoreAllMocks();
      }
    }, 10_000);
  });
});

/**
 * The one question `profit_drop` asks of the rollups. It is one method, not
 * two, because the two numbers only mean anything together: the trailing
 * average deliberately excludes the latest rollup, so the comparison is
 * "latest against its own history" and not "latest against a window that
 * already contains it". Split across two calls, that invariant lived in the
 * caller — which is how the check came to own two queries against a table it
 * does not.
 */
describe("MetricsRepo.latestAgainstTrailingAverage", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await resetDatabase(pool);
  });

  const NOW = new Date("2026-01-01T12:00:00Z");
  const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

  const insertRollup = async (windowEnd: Date, creditsPerHour: number) => {
    await pool.query(
      `INSERT INTO metrics_rollup (window_start, window_end, computed_at, credits_per_hour, extraction_units, error_rate)
       VALUES ($1, $2, $2, $3, 0, 0)`,
      [new Date(windowEnd.getTime() - 3_600_000), windowEnd, creditsPerHour]
    );
  };

  it("excludes the latest rollup from the average it is compared against", async () => {
    await insertRollup(hoursAgo(3), 1000);
    await insertRollup(hoursAgo(2), 2000);
    await insertRollup(hoursAgo(1), 300); // the latest, and the collapse

    const result = await new MetricsRepo(pool, { now: () => NOW }).latestAgainstTrailingAverage(NOW, 6 * 3_600_000);
    expect(result).not.toBeNull();
    if (result === null) throw new Error("expected a result");
    expect(result.latest).toBe(300);
    // 1500, not 1100: including the collapsed window would drag the baseline
    // toward it and make a real drop look shallower than it is.
    expect(result.trailingAverage).toBe(1500);
    expect(result.sampleCount).toBe(2);
  });

  it("does not reach past the trailing window", async () => {
    await insertRollup(hoursAgo(20), 9000); // yesterday, irrelevant
    await insertRollup(hoursAgo(3), 1000);
    await insertRollup(hoursAgo(1), 300);

    const result = await new MetricsRepo(pool, { now: () => NOW }).latestAgainstTrailingAverage(NOW, 6 * 3_600_000);
    if (result === null) throw new Error("expected a result");
    expect(result.trailingAverage).toBe(1000);
    expect(result.sampleCount).toBe(1);
  });

  it("has no answer at all before the first rollup exists", async () => {
    expect(await new MetricsRepo(pool, { now: () => NOW }).latestAgainstTrailingAverage(NOW, 6 * 3_600_000)).toBeNull();
  });
});
