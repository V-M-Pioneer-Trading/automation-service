import type { Pool } from "pg";
import { createPool, migrate } from "../db";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Stub } from "../testSupport/stubServers";
import { MAX_STATUS_BYTES, parseResetDate, RESET_CHECK_INTERVAL_MS, UniverseResetWatcher } from "../universeReset";

/**
 * meta#352: after a game reset the stored market and observation rows describe a
 * universe that is gone. The watcher polls auth-service's public status, and a
 * newer `resetDate` empties the five tables. It runs against the test Postgres
 * and this file's own counting status stub (never the shared auth stub center).
 */

const D1 = "2026-12-01T00:00:00Z";
const D2 = "2026-12-14T00:00:00Z";
const BEFORE_D1 = new Date("2026-11-20T00:00:00Z");
const BETWEEN = new Date("2026-12-07T00:00:00Z");
const AFTER_D2 = new Date("2026-12-20T00:00:00Z");

describe("parseResetDate", () => {
  it.each([
    ['{"resetDate":"2026-12-14T00:00:00Z"}', "2026-12-14T00:00:00.000Z"],
    ['{"resetDate":"2026-12-14T02:00:00+02:00"}', "2026-12-14T00:00:00.000Z"],
    ['{"resetDate":"2026-12-14T00:00:00.250Z"}', "2026-12-14T00:00:00.250Z"],
    ['{"resetDate":"2026-12-14"}', "2026-12-14T00:00:00.000Z"],
    ['{"resetDate":" 2026-12-14 ","other":1}', "2026-12-14T00:00:00.000Z"],
  ])("reads %s", (body, iso) => {
    expect(parseResetDate(body)?.toISOString()).toBe(iso);
  });

  it.each([
    "",
    "not json",
    "null",
    "[]",
    "{}",
    '{"resetDate":null}',
    '{"resetDate":""}',
    '{"resetDate":"   "}',
    '{"resetDate":12}',
    '{"resetDate":"yesterday"}',
    '{"resetDate":"2026-12-14T00:00:00"}', // no zone: local time is a guess
    '{"resetDate":"2026-13-45"}',
  ])("treats %j as unknown", (body) => {
    expect(parseResetDate(body)).toBeNull();
  });
});

describe("UniverseResetWatcher (meta#352)", () => {
  let pool: Pool;
  let status: Stub;
  let reply: { status: number; body: string };
  let logs: string[];
  let watchers: UniverseResetWatcher[];
  const clock = new FakeClock(new Date("2026-12-21T00:00:00Z"));

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await resetDatabase(pool);
    logs = [];
    watchers = [];
    reply = { status: 200, body: JSON.stringify({ resetDate: D1 }) };
    status = await startStub(() => reply);
  });

  afterEach(async () => {
    // Drain before the next beforeEach truncates: a poll in flight would write behind it.
    await Promise.all(watchers.map((w) => w.stop()));
    await status.close();
  });

  const watcher = (overrides: { fetchImpl?: typeof fetch } = {}) => {
    const w = new UniverseResetWatcher({
      pool,
      clock,
      statusUrl: `${status.url}/auth/v1/status`,
      log: (line) => logs.push(line),
      ...overrides,
    });
    watchers.push(w);
    return w;
  };
  const answer = (resetDate: string | null) => {
    reply = { status: 200, body: JSON.stringify({ resetDate }) };
  };
  const seed = async (at: Date) => {
    await pool.query("INSERT INTO market_intel (waypoint, last_refreshed_at) VALUES ('X1-A-M1', $1)", [at]);
    await pool.query(
      "INSERT INTO mining_observation (ship_symbol, asteroid_waypoint, observed_at, revenue, cycle_hours) VALUES ('S-1', 'X1-A-B1', $1, 100, 1)",
      [at]
    );
    await pool.query("INSERT INTO travel_observation (observed_at, distance, hours) VALUES ($1, 10, 1)", [at]);
    await pool.query("INSERT INTO flight_observation (observed_at, ship_symbol, destination_waypoint) VALUES ($1, 'S-1', 'X1-A-B1')", [at]);
    await pool.query("INSERT INTO dwell_observation (observed_at, ship_symbol, task_kind, task_hours, travel_distance) VALUES ($1, 'S-1', 'scout', 1, 0)", [at]);
  };
  const counts = async () => {
    const { rows } = await pool.query<{ m: string; o: string; t: string; f: string; d: string }>(
      `SELECT (SELECT count(*) FROM market_intel) AS m, (SELECT count(*) FROM mining_observation) AS o,
              (SELECT count(*) FROM travel_observation) AS t, (SELECT count(*) FROM flight_observation) AS f,
              (SELECT count(*) FROM dwell_observation) AS d`
    );
    return [Number(rows[0].m), Number(rows[0].o), Number(rows[0].t), Number(rows[0].f), Number(rows[0].d)];
  };
  const stored = async () => {
    const { rows } = await pool.query<{ reset_date: Date }>("SELECT reset_date FROM universe_reset WHERE id = 1");
    return rows.length === 0 ? null : rows[0].reset_date.toISOString();
  };
  const dropEvents = async () => {
    const { rows } = await pool.query<{ detail: Record<string, unknown> }>(
      "SELECT detail FROM event_log WHERE type = 'universe_reset_dropped' ORDER BY id"
    );
    return rows.map((r) => r.detail);
  };

  it("polls once at start, before the first interval, and stores the date with a log line", async () => {
    const w = watcher();
    w.start();
    await w.firstPoll();

    expect(status.calls.map((c) => `${c.method} ${c.url}`)).toEqual(["GET /auth/v1/status"]);
    expect(await stored()).toBe("2026-12-01T00:00:00.000Z");
    expect(logs).toContain("universe reset check: stored 2026-12-01T00:00:00.000Z");
    expect(RESET_CHECK_INTERVAL_MS).toBe(60_000);
  });

  it("sends no credential with the status request", async () => {
    const w = watcher();
    await w.forceTick();
    expect(status.calls[0].headers.authorization).toBeUndefined();
    expect(status.calls[0].body).toBe("");
  });

  describe("a later resetDate", () => {
    it("empties the five tables, stores the date and appends one event, in one go", async () => {
      const w = watcher();
      await w.forceTick(); // stores D1 (no rows yet)
      await seed(BETWEEN);
      await pool.query("INSERT INTO market_intel (waypoint, last_refreshed_at) VALUES ('X1-A-M2', $1)", [BETWEEN]);
      answer(D2);

      await w.forceTick();

      expect(await counts()).toEqual([0, 0, 0, 0, 0]);
      expect(await stored()).toBe("2026-12-14T00:00:00.000Z");
      expect(await dropEvents()).toEqual([
        {
          from: "2026-12-01T00:00:00.000Z",
          to: "2026-12-14T00:00:00.000Z",
          deleted: { market_intel: 2, mining_observation: 1, travel_observation: 1, flight_observation: 1, dwell_observation: 1 },
        },
      ]);
    });

    it("leaves every other table alone", async () => {
      const w = watcher();
      await w.forceTick();
      await seed(BETWEEN);
      await pool.query("INSERT INTO event_log (occurred_at, type, detail) VALUES ($1, 'mining_extract', '{}')", [BETWEEN]);
      answer(D2);

      await w.forceTick();

      const { rows } = await pool.query<{ n: string }>("SELECT count(*) AS n FROM event_log WHERE type = 'mining_extract'");
      expect(rows[0].n).toBe("1");
    });

    it("drops once: the same date again deletes nothing, rows written after the drop survive", async () => {
      const w = watcher();
      await w.forceTick();
      await seed(BETWEEN);
      answer(D2);
      await w.forceTick();
      await seed(AFTER_D2);

      for (let i = 0; i < 3; i++) await w.forceTick();

      expect(await counts()).toEqual([1, 1, 1, 1, 1]);
      expect(await dropEvents()).toHaveLength(1);
    });
  });

  describe("the same instant, however it is written (a false drop would wipe a live universe)", () => {
    it("never drops for equal dates in other RFC 3339 forms or a plain date, polled repeatedly", async () => {
      const w = watcher();
      await w.forceTick();
      await seed(AFTER_D2);
      for (const form of ["2026-12-01T00:00:00Z", "2026-12-01T00:00:00.000Z", "2026-12-01T02:00:00+02:00", "2026-11-30T19:00:00-05:00", "2026-12-01"]) {
        for (let i = 0; i < 3; i++) {
          answer(form);
          await w.forceTick();
        }
      }
      expect(await counts()).toEqual([1, 1, 1, 1, 1]);
      expect(await dropEvents()).toEqual([]);
      expect(await stored()).toBe("2026-12-01T00:00:00.000Z");
    });
  });

  describe("an older date than the stored one", () => {
    it("keeps the store and the date, and says so once per distinct older date", async () => {
      answer(D2);
      const w = watcher();
      await w.forceTick();
      await seed(AFTER_D2);
      answer(D1);

      await w.forceTick();
      await w.forceTick();

      expect(await counts()).toEqual([1, 1, 1, 1, 1]);
      expect(await stored()).toBe("2026-12-14T00:00:00.000Z");
      expect(logs.filter((l) => l.includes("older than stored"))).toHaveLength(1);
    });
  });

  describe("an answer that is not a readable date changes nothing and never throws", () => {
    const failures: [string, () => void][] = [
      ["a 500", () => { reply = { status: 500, body: "{}" }; }],
      ["a 404", () => { reply = { status: 404, body: "{}" }; }],
      ["a redirect", () => { reply = { status: 302, body: "{}" }; }],
      ["garbage", () => { reply = { status: 200, body: "<html>" }; }],
      ["a null resetDate", () => { answer(null); }],
      ["a missing resetDate", () => { reply = { status: 200, body: "{}" }; }],
      ["a blank resetDate", () => { reply = { status: 200, body: '{"resetDate":" "}' }; }],
      ["an answer over 64 KiB", () => { reply = { status: 200, body: JSON.stringify({ resetDate: D2, pad: "x".repeat(MAX_STATUS_BYTES) }) }; }],
    ];
    it.each(failures)("%s", async (_name, arrange) => {
      const w = watcher();
      await w.forceTick(); // stored D1
      await seed(BETWEEN);
      arrange();

      await expect(w.forceTick()).resolves.toBeUndefined();

      expect(await counts()).toEqual([1, 1, 1, 1, 1]);
      expect(await stored()).toBe("2026-12-01T00:00:00.000Z");
    });

    it("a timeout or a refused connection", async () => {
      const w = watcher({ fetchImpl: () => Promise.reject(new DOMException("timed out", "TimeoutError")) });
      await seed(BEFORE_D1);
      await expect(w.forceTick()).resolves.toBeUndefined();
      expect(await counts()).toEqual([1, 1, 1, 1, 1]);
      expect(await stored()).toBeNull();
    });

    it("one WARN per failure streak and one INFO on recovery", async () => {
      const w = watcher();
      reply = { status: 500, body: "{}" };
      await w.forceTick();
      await w.forceTick();
      await w.forceTick();
      expect(logs.filter((l) => l.includes("WARN"))).toHaveLength(1);

      answer(D1);
      await w.forceTick();
      expect(logs.filter((l) => l.includes("recovered"))).toHaveLength(1);

      reply = { status: 500, body: "{}" };
      await w.forceTick();
      expect(logs.filter((l) => l.includes("WARN"))).toHaveLength(2);
    });

    it("a database failure rolls back, drops nothing and does not throw", async () => {
      const w = watcher();
      await w.forceTick();
      await seed(BETWEEN);
      answer(D2);
      await pool.query("ALTER TABLE universe_reset RENAME TO universe_reset_away");
      try {
        await expect(w.forceTick()).resolves.toBeUndefined();
      } finally {
        await pool.query("ALTER TABLE universe_reset_away RENAME TO universe_reset");
      }
      expect(await counts()).toEqual([1, 1, 1, 1, 1]);
      expect(await stored()).toBe("2026-12-01T00:00:00.000Z");
    });
  });

  describe("first run, with nothing stored", () => {
    it("stores the date and drops nothing when every row is newer than it", async () => {
      await seed(BETWEEN);
      await watcher().forceTick();

      expect(await counts()).toEqual([1, 1, 1, 1, 1]);
      expect(await stored()).toBe("2026-12-01T00:00:00.000Z");
      expect(await dropEvents()).toEqual([]);
    });

    it.each([
      ["market_intel", "UPDATE market_intel SET last_refreshed_at = $1"],
      ["mining_observation", "UPDATE mining_observation SET observed_at = $1"],
      ["travel_observation", "UPDATE travel_observation SET observed_at = $1"],
      ["flight_observation", "UPDATE flight_observation SET observed_at = $1"],
      ["dwell_observation", "UPDATE dwell_observation SET observed_at = $1"],
    ])("drops all five when %s holds one row older than the date (a reset before the first poll)", async (_table, older) => {
      await seed(BETWEEN);
      await pool.query(older, [BEFORE_D1]);

      await watcher().forceTick();

      expect(await counts()).toEqual([0, 0, 0, 0, 0]);
      expect(await stored()).toBe("2026-12-01T00:00:00.000Z");
      expect(await dropEvents()).toEqual([
        { from: null, to: "2026-12-01T00:00:00.000Z", deleted: expect.any(Object) as unknown },
      ]);
    });

    it("on empty tables just stores the date", async () => {
      await watcher().forceTick();
      expect(await stored()).toBe("2026-12-01T00:00:00.000Z");
      expect(await dropEvents()).toEqual([]);
    });

    it("a restart neither repeats a drop nor misses one", async () => {
      await seed(BEFORE_D1);
      await watcher().forceTick(); // drops, stores D1
      await seed(BETWEEN);

      const restarted = watcher(); // new process, same database
      await restarted.forceTick();
      expect(await counts()).toEqual([1, 1, 1, 1, 1]); // not repeated
      expect(await dropEvents()).toHaveLength(1);

      answer(D2); // a reset while the service was down
      const again = watcher();
      await again.forceTick();
      expect(await counts()).toEqual([0, 0, 0, 0, 0]); // not missed
      expect(await dropEvents()).toHaveLength(2);
    });
  });

  it("start() twice arms one loop and runs one first poll", async () => {
    const w = watcher();
    w.start();
    w.start();
    await w.firstPoll();
    expect(status.calls).toHaveLength(1);
  });

  it("holds no game client: a drop makes no request but the status read", async () => {
    // The watcher's only collaborators are the pool, the clock and the status URL; this pins it from the wire side.
    const w = watcher();
    await w.forceTick();
    await seed(BETWEEN);
    answer(D2);
    await w.forceTick();
    expect(status.calls.every((c) => c.url === "/auth/v1/status" && c.method === "GET")).toBe(true);
  });
});
