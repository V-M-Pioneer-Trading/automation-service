import { AnomalyAcknowledgements } from "../anomalyAcknowledgement";
import { stopBackgroundSchedulers } from "../testSupport/appHooks";
import request from "supertest";
import type { Pool } from "pg";
import { FakeClock } from "../testSupport/fakeClock";
import { createTestApp } from "../testSupport/createTestApp";
import { createPool, migrate } from "../db";
import { RetentionScheduler } from "../retentionScheduler";
import { EventLog } from "../eventLog";
import { ObservationRepo } from "../observations";
import { resetDatabase } from "../testSupport/resetDatabase";
import { databaseUrl } from "../testSupport/databaseUrl";

/** The metrics rollup is gone (meta#476); what is left is the context read and a table older databases still hold. */
describe("automation-service metrics context without rollups (meta#476)", () => {
  let pool: Pool;
  let clock: FakeClock;

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });

  afterAll(async () => {
    await pool.query("DROP TABLE IF EXISTS metrics_rollup");
    await pool.end();
  });

  beforeEach(async () => {
    await resetDatabase(pool);
    await pool.query("DROP TABLE IF EXISTS metrics_rollup");
    clock = new FakeClock(new Date("2026-01-01T00:00:00Z"));
  });

  /** The table as an earlier image made it, with a row far past the retention cutoff. */
  const olderDatabase = async () => {
    await pool.query(`CREATE TABLE metrics_rollup (
      id BIGSERIAL PRIMARY KEY, window_start TIMESTAMPTZ NOT NULL, window_end TIMESTAMPTZ NOT NULL,
      computed_at TIMESTAMPTZ NOT NULL, credits_per_hour DOUBLE PRECISION NOT NULL,
      extraction_units INTEGER NOT NULL, error_rate DOUBLE PRECISION NOT NULL)`);
    await pool.query(`INSERT INTO metrics_rollup (window_start, window_end, computed_at, credits_per_hour, extraction_units, error_rate)
      VALUES ('2025-01-01', '2025-01-01', '2025-01-01', 100, 1, 0)`);
  };
  const rows = async () => (await pool.query("SELECT * FROM metrics_rollup")).rows as unknown[];

  it.each(["", "?rollupLimit=5", "?rollupLimit=nonsense"])("serves /metrics/context%s with no rollups and the recent events", async (query) => {
    await olderDatabase();
    await pool.query(`INSERT INTO event_log (occurred_at, type, detail) VALUES ($1, 'armed', '{}')`, [clock.now()]);
    const gateway = createTestApp(pool, clock);
    const res = await request(gateway).get(`/api/automation/v1/metrics/context${query}`);
    await stopBackgroundSchedulers(gateway);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ rollups: [], events: [expect.objectContaining({ type: "armed" })] });
  });

  it("makes no rollup table in a new database", async () => {
    await migrate(pool);
    expect((await pool.query("SELECT to_regclass('metrics_rollup') AS t")).rows).toEqual([{ t: null }]);
  });

  it("leaves the table of an older database and its rows alone, through migrate and retention", async () => {
    await olderDatabase();
    const before = await rows();
    await migrate(pool);
    const log: string[] = [];
    await new RetentionScheduler({
      events: new EventLog(pool, clock),
      observations: new ObservationRepo(pool, clock),
      acknowledgements: new AnomalyAcknowledgements(pool, clock),
      clock,
      intervalMs: 3_600_000,
      log: (line) => log.push(line),
    }).forceTick();
    expect(await rows()).toEqual(before);
    expect(log).toEqual([]);
  });
});
