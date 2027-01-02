import { forceAnomalyTick, stopBackgroundSchedulers } from "../testSupport/appHooks";
import http from "http";
import type { AddressInfo } from "net";
import request from "supertest";
import type { Pool } from "pg";
import { FakeClock } from "../testSupport/fakeClock";
import { createTestApp } from "../testSupport/createTestApp";
import { bearer } from "../testSupport/authTokens";
import { createPool, migrate } from "../db";
import { resetDatabase } from "../testSupport/resetDatabase";
import { KNOB_NAMES, KnobRepo } from "../knobs";
import { AnomalyChecker } from "../anomaly";
import { databaseUrl } from "../testSupport/databaseUrl";
import { ShipTaskRepo } from "../shipTaskRepo";

interface AnomalyRow {
  id: number;
  type: string;
  detail: Record<string, unknown>;
  deliveredAt: string | null;
}
interface DeliveryRow {
  delivery_attempts: string | number;
  delivered_at: Date | null;
}
const digestAnomalies = (res: request.Response): AnomalyRow[] => (res.body as { anomalies: AnomalyRow[] }).anomalies;
const digestEvents = (res: request.Response): { type: string }[] => (res.body as { events: { type: string }[] }).events;

function startStubServer(handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void) {
  const calls: { method: string; url: string; body: string }[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer | string) => {
      body += String(c);
    });
    req.on("end", () => {
      calls.push({ method: req.method ?? "", url: req.url ?? "", body });
      handler(req, body, res);
    });
  });
  return { server, calls };
}

const respondJson = (res: http.ServerResponse, status: number, data: unknown) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
};

/** A covered hour of `GET /earnings`, `autopilot` being what is left of net without the hand and unattributed money. */
const hour = (autopilot: number, money: { net?: unknown; byHandNet?: number; unattributedNet?: number } = {}) => {
  const byHandNet = money.byHandNet ?? 100;
  const unattributedNet = money.unattributedNet ?? 30;
  return { covered: true, money: { net: autopilot + byHandNet + unattributedNet, byHandNet, unattributedNet, ...money.net !== undefined ? { net: money.net } : {} } };
};
const UNCOVERED = { covered: false, money: null };

describe("automation-service anomaly detection (meta#15)", () => {
  let pool: Pool;
  let clock: FakeClock;
  let webhook: ReturnType<typeof startStubServer>;
  let webhookUrl: string;
  let webhookStatus = 200;
  let credits = 100_000;
  let earnings: { status?: number; body?: unknown; delayMs?: number };

  let agent: ReturnType<typeof startStubServer>;
  let agentUrl: string;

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
    webhookStatus = 200;
    credits = 100_000;
    earnings = { status: 200, body: { buckets: [] } };

    webhook = startStubServer((_req, _body, res) => {
      res.writeHead(webhookStatus);
      res.end();
    });
    agent = startStubServer((req, _body, res) => {
      if (req.url === "/copy/agent" && req.method === "GET") {
        respondJson(res, 200, { credits });
        return;
      }
      if (req.url === "/earnings?hours=6" && req.method === "GET") {
        const { status = 200, body = {}, delayMs = 0 } = earnings;
        setTimeout(() => { respondJson(res, status, body); }, delayMs);
        return;
      }
      // The per-ship checks read the fleet from the copy (meta#198): one ship, the one these tests give a row.
      if (req.url === "/copy/ships" && req.method === "GET") {
        respondJson(res, 200, [{ symbol: "MINING-1" }]);
        return;
      }
      respondJson(res, 404, { error: "not found" });
    });

    await Promise.all([
      new Promise<void>((r) => webhook.server.listen(0, r)),
      new Promise<void>((r) => agent.server.listen(0, r)),
    ]);
    webhookUrl = `http://127.0.0.1:${String((webhook.server.address() as AddressInfo).port)}`;
    agentUrl = `http://127.0.0.1:${String((agent.server.address() as AddressInfo).port)}`;
  });

  let gateways: ReturnType<typeof createTestApp>[] = [];
  afterEach(async () => {
    // Stop the background schedulers FIRST, before the (async, real-HTTP-round-
    // trip) abort call — every extra await here widens the window in which a
    // still-ticking interval can fire once more and write into what's about to
    // become the next test's freshly-truncated tables.
    await Promise.all(gateways.map((g) => stopBackgroundSchedulers(g)));
    await Promise.all(gateways.map((g) => request(g).post("/api/automation/v1/autopilot/abort").set("Authorization", bearer())));
    gateways = [];
    await Promise.all([
      new Promise<void>((r) => webhook.server.close(() => { r(); })),
      new Promise<void>((r) => agent.server.close(() => { r(); })),
    ]);
  });

  const app = (opts: { intervalMs?: number; withMining?: boolean; noWebhook?: boolean } = {}) => {
    const mining = opts.withMining
      ? {
          agentServiceUrl: agentUrl,
          fleetServiceUrl: agentUrl, // unused by these tests, but required by MiningConfig
          navigationServiceUrl: agentUrl,
          marketServiceUrl: agentUrl,
          schedulerIntervalMs: 100_000, // effectively never ticks — these tests drive state directly
          replanIntervalMs: 100_000,
        }
      : undefined;
    const gateway = createTestApp(pool, clock, mining, {
      webhookUrl: opts.noWebhook ? null : webhookUrl,
      intervalMs: opts.intervalMs ?? 100_000, // never fires on its own; forceAnomalyTick drives every tick
    });
    gateways.push(gateway);
    return gateway;
  };

  /**
   * One tick, one set of thresholds — the rule `DecisionContext` already enforces
   * for the planner, arriving here (meta#75 B6).
   *
   * Counting reads rather than racing a write, because the failure it prevents
   * is a race: eight `get`s inside the checks, all concurrent, plus a ninth for
   * the dedupe window after they returned. No threshold was read twice, so the
   * hazard is two *different* knobs arriving from either side of an operator's
   * edits — a tick judging the fleet under one policy and suppressing under
   * another.
   *
   * The arrangement matters as much as the assertion. Three of the eight reads
   * sit behind early returns — `checkShipIdle` needs a live ship,
   * `detectNoEarnings` an armed autopilot, `detectProfitDrop` enough covered hours to
   * compare against — so on an idle, shipless fixture a check reading its own
   * knob goes unnoticed. This one reaches all eight.
   */
  it("reads the knob table exactly once per anomaly tick, and every check gets that snapshot", async () => {
    const getValues = jest.spyOn(KnobRepo.prototype, "getValues");
    const get = jest.spyOn(KnobRepo.prototype, "get");
    const runChecks = jest.spyOn(AnomalyChecker.prototype, "runFleetChecks");
    try {
      const gateway = app({ withMining: true });
      await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});
      // A ship with a target, so `checkShipIdle` runs rather than returning on
      // a null task.
      await pool.query(
        `INSERT INTO ship_task (ship_symbol, phase, asteroid_waypoint, updated_at) VALUES ($1, 'TRAVEL_TO_ASTEROID', 'X1-BELT', $2)`,
        ["MINING-1", clock.now()]
      );
      // Three covered hours: `profit_drop` needs a newest plus two behind it before it reads `profitDropFraction`.
      earnings = { status: 200, body: { buckets: [hour(1000), hour(1000), hour(1000)] } };

      getValues.mockClear();
      get.mockClear();
      runChecks.mockClear();

      await forceAnomalyTick(gateway);

      // Called at all: without this the count below is satisfied by a tick that
      // never ran a check.
      expect(runChecks).toHaveBeenCalledTimes(1);
      const snapshot = runChecks.mock.calls[0][0];
      expect(Object.keys(snapshot).sort()).toEqual([...KNOB_NAMES].sort());

      expect(agent.calls.map((x) => x.url)).toContain("/earnings?hours=6");
      expect(getValues).toHaveBeenCalledTimes(1);
      expect(get).not.toHaveBeenCalled();
    } finally {
      getValues.mockRestore();
      get.mockRestore();
      runChecks.mockRestore();
    }
  }, 15_000);

  const waitForAnomaly = async (gateway: ReturnType<typeof createTestApp>, type: string, maxTicks = 200) => {
    for (let tick = 0; tick <= maxTicks; tick++) {
      const res = await request(gateway).get("/api/automation/v1/anomalies/digest?windowMinutes=10080");
      const found = digestAnomalies(res).find((a) => a.type === type);
      if (found !== undefined) return found;
      await forceAnomalyTick(gateway);
    }
    throw new Error(`timed out waiting for anomaly type ${type}`);
  };

  // `settleTicks` rather than a settle *delay*: proving a negative needs the
  // loop to have actually had its chances, and sleeping only ever proved that
  // wall-clock time passed on a loop that might not have ticked at all.
  const expectNoAnomaly = async (gateway: ReturnType<typeof createTestApp>, type: string, settleTicks = 3) => {
    for (let tick = 0; tick < settleTicks; tick++) await forceAnomalyTick(gateway);
    const res = await request(gateway).get("/api/automation/v1/anomalies/digest?windowMinutes=10080");
    expect(digestAnomalies(res).some((a) => a.type === type)).toBe(false);
  };

  /**
   * Regression: these four were written to the event log and then filtered out
   * of the digest — the record existed, the page nobody reads it on did not.
   *
   * `contract_discovery_error` is the one with a scar: decision 19's outage
   * took the whole autonomous loop down, and it was found by grepping the raw
   * event log for this type, because the digest — the surface built for exactly
   * that hourly review — was dropping it.
   */
  it("surfaces silent-degradation, contention and config events in the digest", async () => {
    const gateway = app();
    const written = [
      ["contract_discovery_error", { message: "agent-service 401" }],
      ["observation_write_error", { message: "insert failed" }],
      ["dispatch_standby", { shipSymbol: "MINING-1" }],
      ["knob_changed", { name: "mine.taskWeight", from: 1, to: 0, actor: "user_test" }],
      ["knob_clamped", { name: "mine.taskWeight", requested: 5, clampedTo: 1 }],
      ["universe_reset_dropped", { from: null, to: "2026-01-01T00:00:00.000Z", deleted: { market_intel: 1 } }],
    ] as const;
    for (const [type, detail] of written) {
      await pool.query(`INSERT INTO event_log (occurred_at, type, detail) VALUES ($1, $2, $3)`, [
        clock.now(),
        type,
        JSON.stringify(detail),
      ]);
    }

    const res = await request(gateway).get("/api/automation/v1/anomalies/digest?windowMinutes=10080");
    const types = digestEvents(res).map((e) => e.type);
    for (const [type] of written) expect(types).toContain(type);
  }, 10_000);

  // The other half of the rule: the digest is bounded and read by a human, so
  // routine per-tick chatter stays out of it. mining_extract is the archetype —
  // one per cycle per ship, and the anomaly checks already summarize it.
  it("keeps routine per-tick events out of the digest", async () => {
    const gateway = app();
    for (const type of ["mining_extract", "mining_sell", "mining_cooldown_wait", "contract_deliver"]) {
      await pool.query(`INSERT INTO event_log (occurred_at, type, detail) VALUES ($1, $2, '{}')`, [clock.now(), type]);
    }

    const res = await request(gateway).get("/api/automation/v1/anomalies/digest?windowMinutes=10080");
    expect(digestEvents(res)).toHaveLength(0);
  }, 10_000);

  it("fires ship_idle when a mining task hasn't changed in over the knob threshold, only while armed and live", async () => {
    await pool.query(
      `INSERT INTO ship_task (ship_symbol, phase, asteroid_waypoint, updated_at) VALUES ($1, 'EXTRACT', 'X1-BELT', $2)`,
      ["MINING-1", clock.now()]
    );
    const gateway = app({ withMining: true });
    await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});

    await expectNoAnomaly(gateway, "ship_idle"); // not idle yet (default threshold is 10 minutes)

    clock.advance(11 * 60 * 1000);
    const anomaly = await waitForAnomaly(gateway, "ship_idle");
    expect(anomaly.detail.shipSymbol).toBe("MINING-1");
    expect(anomaly.detail.idleMinutes).toBeGreaterThan(10);
  }, 10_000);

  it("does not fire ship_idle while disarmed, even with a stale task", async () => {
    await pool.query(
      `INSERT INTO ship_task (ship_symbol, phase, asteroid_waypoint, updated_at) VALUES ($1, 'EXTRACT', 'X1-BELT', $2)`,
      ["MINING-1", clock.now()]
    );
    clock.advance(60 * 60 * 1000);
    const gateway = app({ withMining: true });
    await expectNoAnomaly(gateway, "ship_idle");
  }, 10_000);

  /**
   * `profit_drop` (meta#476): judged on the autopilot's own money in agent-service's hourly ledger, newest hour first.
   * A bucket's number is net less what was bought or sold by hand and what nothing says.
   */
  describe("profit_drop on agent-service's earnings", () => {
    const judge = async (buckets: unknown[] | { status?: number; body?: unknown }) => {
      earnings = Array.isArray(buckets) ? { status: 200, body: { buckets } } : { status: 200, body: {}, ...buckets };
      const gateway = app({ withMining: true });
      await forceAnomalyTick(gateway);
      const res = await request(gateway).get("/api/automation/v1/anomalies/digest?windowMinutes=10080");
      expect(agent.calls.map((c) => c.url)).toContain("/earnings?hours=6"); // judged, not merely quiet
      return digestAnomalies(res).find((x) => x.type === "earnings_stalled")?.detail;
    };

    it("fires when the newest hour is below half the mean of the other covered hours", async () => {
      expect(await judge([hour(499), hour(1000), hour(1400), hour(600), UNCOVERED, UNCOVERED])).toEqual({
        reasons: ["profit_drop"],
        latestCreditsPerHour: 499,
        avg6hCreditsPerHour: 1000,
        fraction: 0.5,
      });
    });

    it("fires on a negative newest hour", async () => {
      expect(await judge([hour(-200), hour(1000), hour(1000)])).toMatchObject({ latestCreditsPerHour: -200 });
    });

    it.each<[string, unknown[]]>([
      ["the newest hour is at half the mean", [hour(500), hour(1000), hour(1000)]],
      ["the newest hour is healthy", [hour(1000), hour(1000), hour(1000)]],
      ["a purchase by hand is in the newest hour", [hour(800, { byHandNet: -90_000 }), hour(1000), hour(1000)]],
      ["an unattributed purchase is in the newest hour", [hour(800, { unattributedNet: -90_000 }), hour(1000), hour(1000)]],
      ["only one earlier hour is covered", [hour(0), hour(1000), UNCOVERED]],
      ["the mean is not positive", [hour(-5000), hour(1000), hour(-1000)]],
      ["the newest hour is not covered", [UNCOVERED, hour(1000), hour(1000)]],
      ["the ledger has no hour", []],
    ])("says nothing when %s", async (_name, buckets) => {
      expect(await judge(buckets)).toBeUndefined();
    });

    it.each<[string, { status?: number; body?: unknown; delayMs?: number }]>([
      ["answers 404", { status: 404 }],
      ["answers without buckets", { body: { total: {} } }],
      ["drops `net`", { body: { buckets: [{ covered: true, money: { byHandNet: 0, unattributedNet: 0 } }, hour(1000), hour(1000)] } }],
      ["sends `net` as a string", { body: { buckets: [hour(1, { net: "0" }), hour(1000), hour(1000)] } }],
      ["drops `covered`", { body: { buckets: [{ money: {} }, hour(1000), hour(1000)] } }],
      // A body that would fire: only giving up after 5 s keeps it quiet.
      ["does not answer in time", { delayMs: 6000, body: { buckets: [hour(0), hour(1000), hour(1000)] } }],
    ])("says nothing, logs one line and judges the rest when agent-service %s", async (_name, answer) => {
      const log = jest.spyOn(console, "error").mockImplementation(() => undefined);
      await pool.query(
        `INSERT INTO ship_task (ship_symbol, phase, asteroid_waypoint, failure_count, updated_at) VALUES ('MINING-1', 'EXTRACT', 'X1-BELT', 99, $1)`,
        [clock.now()]
      );
      expect(await judge(answer)).toBeUndefined();
      expect(log.mock.calls.filter((c) => String(c[0]).includes("earnings_read_error"))).toHaveLength(1);
      log.mockRestore();
      const res = await request(gateways[0]).get("/api/automation/v1/anomalies/digest?windowMinutes=10080");
      expect(digestAnomalies(res).map((x) => x.type)).toContain("consecutive_failures");
    }, 20_000);
  });

  it("fires consecutive_failures once a ship's failure_count reaches the knob limit", async () => {
    await pool.query(
      `INSERT INTO ship_task (ship_symbol, phase, failure_count, updated_at) VALUES ($1, 'EXTRACT', $2, $3)`,
      ["MINING-1", 3, clock.now()]
    );
    const gateway = app({ withMining: true });
    const anomaly = await waitForAnomaly(gateway, "consecutive_failures");
    expect(anomaly.detail.shipSymbol).toBe("MINING-1");
    expect(anomaly.detail.failureCount).toBe(3);
  }, 10_000);

  it("does not fire consecutive_failures below the limit", async () => {
    await pool.query(
      `INSERT INTO ship_task (ship_symbol, phase, failure_count, updated_at) VALUES ($1, 'EXTRACT', $2, $3)`,
      ["MINING-1", 2, clock.now()]
    );
    const gateway = app({ withMining: true });
    await expectNoAnomaly(gateway, "consecutive_failures");
  }, 10_000);

  it("fires error_rate when over 10% of ship-task events in the trailing window are errors", async () => {
    const rows = [
      "mining_extract",
      "mining_extract",
      "mining_extract",
      "mining_extract",
      "mining_extract",
      "mining_extract",
      "mining_extract",
      "mining_extract",
      "mining_extract",
      "mining_tick_error",
      "mining_tick_error", // 2/11 > 10%
    ];
    for (const type of rows) {
      await pool.query(`INSERT INTO event_log (occurred_at, type, detail) VALUES ($1, $2, '{}')`, [clock.now(), type]);
    }
    const gateway = app();
    const anomaly = await waitForAnomaly(gateway, "error_rate");
    expect(anomaly.detail.rate).toBeCloseTo(2 / 11, 5);
  }, 10_000);

  /**
   * Regression: the denominator counted only `mining_%` events, but the two
   * error types are logged by the scheduler for *every* task kind — they are
   * misnamed, not mining-specific. So in a window containing only contract
   * work, a single failure divided by a denominator of zero-plus-itself:
   * errors 1, total 1, rate 1.0 against a 0.1 threshold. The alarm fired at
   * 100% on a healthy contract fleet, and `mine.taskWeight = 0` is a
   * supported configuration, so this was reachable without doing anything
   * exotic.
   */
  it("does not fire error_rate on a contract-only window with one failure", async () => {
    const rows = [
      "contract_purchase",
      "contract_deliver",
      "contract_deliver",
      "contract_deliver",
      "contract_deliver",
      "contract_deliver",
      "contract_deliver",
      "contract_deliver",
      "contract_deliver",
      "contract_fulfilled",
      "mining_tick_error", // 1/11 — under the threshold, once contract work counts
    ];
    for (const type of rows) {
      await pool.query(`INSERT INTO event_log (occurred_at, type, detail) VALUES ($1, $2, '{}')`, [clock.now(), type]);
    }
    const gateway = app();
    await expectNoAnomaly(gateway, "error_rate");
  }, 10_000);

  // Scout work counts toward the denominator for the same reason contract work
  // does: `mining_tick_error` is what a failed scout tick logs too.
  it("counts scout work in the error-rate denominator", async () => {
    for (let i = 0; i < 19; i++) {
      await pool.query(`INSERT INTO event_log (occurred_at, type, detail) VALUES ($1, 'scout_market_refresh', '{}')`, [clock.now()]);
    }
    await pool.query(`INSERT INTO event_log (occurred_at, type, detail) VALUES ($1, 'mining_task_failed', '{}')`, [clock.now()]);
    const gateway = app();
    await expectNoAnomaly(gateway, "error_rate"); // 1/20, not 1/1
  }, 10_000);

  it("does not fire error_rate when errors are under the threshold", async () => {
    for (let i = 0; i < 20; i++) {
      await pool.query(`INSERT INTO event_log (occurred_at, type, detail) VALUES ($1, 'mining_extract', '{}')`, [clock.now()]);
    }
    await pool.query(`INSERT INTO event_log (occurred_at, type, detail) VALUES ($1, 'mining_tick_error', '{}')`, [clock.now()]);
    const gateway = app();
    await expectNoAnomaly(gateway, "error_rate");
  }, 10_000);

  it("fires earnings_stalled (reason: credits_flat) when agent credits show no net increase across the window", async () => {
    const gateway = app({ withMining: true });
    await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});

    // Force ticks instead of racing the real setInterval against the fake
    // clock: forceAnomalyTick() drains any tick already in flight and then
    // runs exactly one to completion, so nothing can straddle the mutations
    // below and observe a stale credits value stamped with an already-
    // advanced timestamp (see anomalyScheduler.ts's forceTick doc comment).
    await forceAnomalyTick(gateway); // first snapshot, at window start
    clock.advance(2 * 60 * 60 * 1000 + 60_000); // just past the 2h default window
    credits = 90_000; // credits dropped, not increased
    await forceAnomalyTick(gateway); // snapshot + check in one deterministic tick
    const anomaly = await waitForAnomaly(gateway, "earnings_stalled");
    expect(anomaly.detail.reasons).toContain("credits_flat");
    expect(anomaly.detail.netChange).toBeLessThanOrEqual(0);
  }, 10_000);

  it("does not call credits flat that went into a construction site", async () => {
    const gateway = app({ withMining: true });
    await pool.query("UPDATE knob SET value = 1440 WHERE name = 'anomaly.noEarningsMinutes'");
    await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});

    await forceAnomalyTick(gateway);
    clock.advance(2 * 60 * 60 * 1000 + 60_000);
    await pool.query(`INSERT INTO event_log (occurred_at, type, detail) VALUES ($1, 'construction_purchase', '{"totalPrice": 15000}')`, [clock.now()]);
    credits = 90_000; // 10 000 down, 15 000 of it into the site
    await forceAnomalyTick(gateway);
    await expectNoAnomaly(gateway, "earnings_stalled", 0);
  }, 10_000);

  /** A ship's row: its work, or none; `member`: it has a place on a site, its row last changed `quietMinutes` ago. */
  interface Row {
    work?: "construction" | "mining" | "contract" | "scout";
    member?: boolean;
    manual?: boolean;
    quietMinutes?: number;
  }
  const site: Row = { work: "construction", member: true };

  it.each<[string, Row[], boolean]>([
    ["quiet while ships work on a site, one without work beside them", [site, site, {}], false],
    ["quiet with a probe on scout duty beside the site", [site, { work: "scout" }], false],
    ["quiet whatever a manual ship does", [site, { work: "mining", manual: true }], false],
    ["quiet while a member is between two cycles", [{ member: true, quietMinutes: 9 }], false],
    ["as before once a member stands still for longer", [{ member: true, quietMinutes: 11 }], true],
    ["as before with one ship mining", [site, { work: "mining" }], true],
    ["as before with one ship on a contract", [{ member: true }, { work: "contract" }], true],
    ["as before with only a scout at work", [{ work: "scout" }], true],
    ["as before with a manual ship alone on the site", [{ ...site, manual: true }], true],
    ["as before with no ship at work", [{}], true],
  ])("stalled earnings: %s", async (_what, ships, fires) => {
    const gateway = app({ withMining: true });
    await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});
    await forceAnomalyTick(gateway);
    clock.advance(2 * 60 * 60 * 1000 + 60_000);
    for (const [i, { work, member, manual, quietMinutes }] of ships.entries()) {
      const symbol = `SHIP-${String(i)}`;
      await new ShipTaskRepo(pool, clock).getOrCreate(symbol);
      await pool.query(
        `UPDATE ship_task SET task_kind = COALESCE($2, task_kind), asteroid_waypoint = $3, construction_site = $4, manual = $5, updated_at = $6
          WHERE ship_symbol = $1`,
        [symbol, work ?? null, work === undefined ? null : "X1-A", member === true ? "X1-A" : null, manual === true, new Date(clock.now().getTime() - (quietMinutes ?? 0) * 60_000)]
      );
    }
    credits = 90_000;
    await forceAnomalyTick(gateway);
    if (fires) expect((await waitForAnomaly(gateway, "earnings_stalled")).detail.reasons).toEqual(expect.arrayContaining(["credits_flat", "no_earnings"]));
    else await expectNoAnomaly(gateway, "earnings_stalled", 0);
  }, 10_000);

  it("does not fire earnings_stalled on flat credits when credits have grown", async () => {
    const gateway = app({ withMining: true });
    // This case is about credits_flat alone. The fleet sells nothing across
    // the two hours below, which is exactly what no_earnings exists to catch,
    // so push that window out of the way rather than let a second reason
    // decide the assertion.
    await pool.query("UPDATE knob SET value = 1440 WHERE name = 'anomaly.noEarningsMinutes'");
    await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});

    await forceAnomalyTick(gateway); // first snapshot, at window start
    clock.advance(2 * 60 * 60 * 1000 + 60_000);
    credits = 150_000; // grew
    await forceAnomalyTick(gateway); // snapshot + check in one deterministic tick
    await expectNoAnomaly(gateway, "earnings_stalled", 0); // state is already settled, no wait needed
  }, 10_000);

  /**
   * A fleet left paused used to go completely silent: ship_idle and the
   * credits snapshot both gate on armed-and-live, and profit_drop compares
   * the fleet only against itself, so once its trailing average decayed to
   * zero there was nothing left to fall below. The alarm went quiet exactly
   * when the outage stopped being transient.
   */
  it("fires earnings_stalled (reason: no_earnings) for a fleet left paused with nothing sold", async () => {
    // Forced ticks, not the interval: every step below straddles a FakeClock
    // jump, and a background tick landing mid-setup would judge a window the
    // test hasn't finished arranging yet.
    const gateway = app({ withMining: true, intervalMs: 100_000 });
    await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});
    await request(gateway).post("/api/automation/v1/autopilot/pause").set("Authorization", bearer());

    clock.advance(30 * 60 * 1000); // half the default window: too early to judge
    await forceAnomalyTick(gateway);
    await expectNoAnomaly(gateway, "earnings_stalled", 0);

    clock.advance(31 * 60 * 1000); // now past it, still nothing sold
    await forceAnomalyTick(gateway);
    const anomaly = await waitForAnomaly(gateway, "earnings_stalled");
    expect(anomaly.detail.reasons).toContain("no_earnings");
    expect(anomaly.detail.status).toBe("paused");
    expect(anomaly.detail.lastEarnedAt).toBeNull();
  }, 10_000);

  it("stays quiet while the fleet is still selling, and while it is aborted", async () => {
    const gateway = app({ withMining: true, intervalMs: 100_000 });
    await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});

    clock.advance(61 * 60 * 1000);
    // One sale inside the window is enough: the fleet is working. Written
    // before any tick runs, so the check never sees the half-set-up state.
    await pool.query(`INSERT INTO event_log (occurred_at, type, detail) VALUES ($1, 'mining_sell', '{"totalPrice": 90}')`, [
      new Date(clock.now().getTime() - 60_000),
    ]);
    await forceAnomalyTick(gateway);
    await expectNoAnomaly(gateway, "earnings_stalled", 0);

    // Aborted is the operator saying the fleet should not be working, so
    // earning nothing is the expected state, not an anomaly.
    await request(gateway).post("/api/automation/v1/autopilot/abort").set("Authorization", bearer());
    clock.advance(61 * 60 * 1000);
    await forceAnomalyTick(gateway);
    await expectNoAnomaly(gateway, "earnings_stalled", 0);
  }, 10_000);

  /**
   * Regression: earnings were proven exclusively by `mining_sell`. Contract
   * payments arrive at accept (the advance) and fulfil (the balance) and are
   * neither of them a sell, so a fleet earning well on contracts paged
   * `earnings_stalled` every dedupe window, forever. Worse, this is the check
   * added specifically because it *cannot switch itself off* — so the only way
   * out was widening an `alert` knob, which is the move the class fence exists
   * to prevent.
   */
  it("stays quiet for a fleet earning on contracts rather than sells", async () => {
    const gateway = app({ withMining: true, intervalMs: 100_000 });
    await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});

    clock.advance(61 * 60 * 1000);
    // No mining_sell anywhere in the window — the balance on a fulfilled
    // contract is the only revenue, and it is revenue.
    await pool.query(
      `INSERT INTO event_log (occurred_at, type, detail) VALUES ($1, 'contract_fulfilled', $2)`,
      [new Date(clock.now().getTime() - 60_000), JSON.stringify({ contractId: "c1", payment: 120_000 })]
    );
    await forceAnomalyTick(gateway);
    await expectNoAnomaly(gateway, "earnings_stalled", 0);
  }, 10_000);

  // The advance is paid on acceptance, so it counts on its own.
  it("counts a contract advance as earnings", async () => {
    const gateway = app({ withMining: true, intervalMs: 100_000 });
    await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});

    clock.advance(61 * 60 * 1000);
    await pool.query(
      `INSERT INTO event_log (occurred_at, type, detail) VALUES ($1, 'contract_accepted', $2)`,
      [new Date(clock.now().getTime() - 60_000), JSON.stringify({ contractId: "c2", payment: 40_000 })]
    );
    await forceAnomalyTick(gateway);
    await expectNoAnomaly(gateway, "earnings_stalled", 0);
  }, 10_000);

  /**
   * Regression: detection used to be gated on a webhook URL being configured,
   * so a deployment with no consumer ran no checks and served no digest. That
   * was production's actual state — the whole subsystem silently off, which
   * also left the AI supervisor with no context source. Detection and delivery
   * are now independent: no URL means the page is skipped, nothing else.
   */
  it("runs checks and serves the digest with no webhook configured", async () => {
    const rows = ["mining_extract", "mining_extract", "mining_tick_error", "mining_tick_error"];
    for (const type of rows) {
      await pool.query(`INSERT INTO event_log (occurred_at, type, detail) VALUES ($1, $2, '{}')`, [clock.now(), type]);
    }

    const gateway = app({ noWebhook: true });
    const anomaly = await waitForAnomaly(gateway, "error_rate");

    expect(anomaly.detail.rate).toBeCloseTo(0.5, 5);
    expect(webhook.calls).toHaveLength(0);
  }, 10_000);

  /**
   * "No webhook configured" is not a failed delivery. Counting it as one would
   * burn the anomaly's MAX_DELIVERY_ROUNDS budget against a webhook nobody
   * asked, so anything recorded before a URL was configured would already be
   * past its ceiling and would never be sent once one appeared.
   */
  it("does not spend delivery attempts when there is no webhook to attempt", async () => {
    await pool.query(`INSERT INTO event_log (occurred_at, type, detail) VALUES ($1, 'mining_tick_error', '{}')`, [clock.now()]);

    const gateway = app({ noWebhook: true });
    await waitForAnomaly(gateway, "error_rate");
    // Several more real ticks: redelivery runs on each one, so if a missing
    // webhook were being counted as a failed delivery the counter would climb.
    for (let t = 0; t < 3; t++) await forceAnomalyTick(gateway);

    const { rows } = await pool.query<DeliveryRow>(`SELECT delivery_attempts, delivered_at FROM anomaly WHERE type = 'error_rate'`);
    expect(rows).not.toHaveLength(0);
    for (const row of rows) {
      expect(Number(row.delivery_attempts)).toBe(0);
      expect(row.delivered_at).toBeNull();
    }
  }, 10_000);

  it("fires market_stale for an in-use market no ship has read in person within the window, while fresh ones stay quiet", async () => {
    // Both markets were priced (from afar) for a sell decision just now, so
    // both are "in active use". What separates them is market_intel: when a
    // ship of ours last read each one while docked there — the only read
    // SpaceTraders answers with actual trade goods.
    await pool.query(
      `INSERT INTO event_log (occurred_at, type, detail) VALUES ($1, 'mining_market_selected', $2)`,
      [clock.now(), JSON.stringify({ market: "X1-TEST-FRESH", marketsChecked: ["X1-TEST-STALE", "X1-TEST-FRESH", "X1-TEST-NEVER"] })]
    );
    await pool.query(`INSERT INTO market_intel (waypoint, last_refreshed_at) VALUES ($1, $2), ($3, $4)`, [
      "X1-TEST-STALE",
      new Date(clock.now().getTime() - 45 * 60 * 1000),
      "X1-TEST-FRESH",
      clock.now(),
    ]);
    const gateway = app();
    // Anomalies are persisted one at a time, each followed by its webhook
    // delivery, so wait for both stale markets rather than the first to land.
    let flagged: AnomalyRow[] = [];
    for (let t = 0; t < 200 && flagged.length < 2; t++) {
      const digest = await request(gateway).get("/api/automation/v1/anomalies/digest?windowMinutes=10080");
      flagged = digestAnomalies(digest).filter((a) => a.type === "market_stale");
      if (flagged.length < 2) await forceAnomalyTick(gateway);
    }
    // A few more real ticks: FRESH must stay unflagged even once the loop has
    // had further chances at it. Sleeping never gave it those chances.
    for (let t = 0; t < 3; t++) await forceAnomalyTick(gateway);
    const digest = await request(gateway).get("/api/automation/v1/anomalies/digest?windowMinutes=10080");
    flagged = digestAnomalies(digest).filter((a) => a.type === "market_stale");
    const byMarket = Object.fromEntries(flagged.map((a) => [a.detail.market as string, a.detail]));
    expect(byMarket["X1-TEST-STALE"].staleMinutes).toBeCloseTo(45);
    // Never read in person at all: as stale as it gets, reported without a number to be honest about it.
    expect(byMarket["X1-TEST-NEVER"]).toMatchObject({ staleMinutes: null, lastRefreshedAt: null });
    expect(byMarket["X1-TEST-FRESH"]).toBeUndefined();
  }, 10_000);

  it("does not fire ship_idle for a ship inside a long transit, but does once the wait has elapsed with no progress", async () => {
    // A 30-minute flight is longer than the 10-minute idle threshold. Pre-fix,
    // the check only looked at updated_at, so every long transit paged.
    await pool.query(
      `INSERT INTO ship_task (ship_symbol, phase, asteroid_waypoint, waiting_until, updated_at) VALUES ($1, 'TRAVEL_TO_ASTEROID', 'X1-BELT', $2, $3)`,
      ["MINING-1", new Date(clock.now().getTime() + 30 * 60 * 1000), clock.now()]
    );
    const gateway = app({ withMining: true });
    await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});

    clock.advance(20 * 60 * 1000); // twenty minutes into the flight
    await expectNoAnomaly(gateway, "ship_idle");

    clock.advance(21 * 60 * 1000); // the flight ended 11 minutes ago and nothing has moved since
    const anomaly = await waitForAnomaly(gateway, "ship_idle");
    expect(anomaly.detail.idleMinutes).toBeGreaterThan(10);
    expect(anomaly.detail.idleMinutes).toBeLessThan(12);
  }, 10_000);

  it("persists an anomaly before delivering it, and retries the webhook with backoff on failure before succeeding", async () => {
    webhookStatus = 500;
    await pool.query(
      `INSERT INTO ship_task (ship_symbol, phase, failure_count, updated_at) VALUES ($1, 'EXTRACT', $2, $3)`,
      ["MINING-1", 5, clock.now()]
    );
    const gateway = app({ withMining: true });

    // Persisted as soon as it's detected, before delivery (which retries with
    // backoff — default 3 attempts, ~200ms + ~400ms of delay — has finished).
    // No sleep needed for the backoff: forcing a tick awaits it to completion,
    // and WebhookDelivery's retries happen inside that tick.
    await waitForAnomaly(gateway, "consecutive_failures");
    const attemptsAfterFailure = webhook.calls.length;
    expect(attemptsAfterFailure).toBeGreaterThanOrEqual(3); // default maxAttempts

    const digestBefore = await request(gateway).get("/api/automation/v1/anomalies/digest?windowMinutes=10080");
    expect(digestAnomalies(digestBefore)[0].deliveredAt).toBeNull();

    // Once the webhook recovers, the missed page is sent. Dedupe suppresses a
    // re-fire of the same still-open condition, so without this the alert was
    // lost permanently — the record sat in Postgres looking fine, and no later
    // firing would ever replace it.
    webhookStatus = 200;
    let delivered: string | null = null;
    for (let t = 0; t < 200 && delivered === null; t++) {
      const digest = await request(gateway).get("/api/automation/v1/anomalies/digest?windowMinutes=10080");
      delivered = digestAnomalies(digest)[0].deliveredAt;
      if (delivered === null) await forceAnomalyTick(gateway);
    }
    expect(delivered).not.toBeNull();
    expect(webhook.calls.length).toBeGreaterThan(attemptsAfterFailure);
  }, 10_000);

  it("gives up on an undeliverable anomaly rather than retrying it forever", async () => {
    webhookStatus = 500;
    await pool.query(`INSERT INTO ship_task (ship_symbol, phase, failure_count, updated_at) VALUES ($1, 'EXTRACT', $2, $3)`, [
      "MINING-1",
      5,
      clock.now(),
    ]);
    const gateway = app({ withMining: true });
    const anomaly = await waitForAnomaly(gateway, "consecutive_failures");

    // Rounds are bounded across ticks, not just within one, so a webhook that
    // never comes back can't make every tick pay for it indefinitely. The
    // column counts rounds — one per deliver() call, each of which retries
    // internally — so the HTTP ceiling is this times the per-call budget.
    // Well past MAX_DELIVERY_ROUNDS' worth of ticks. The ceiling is a
    // *cross-tick* bound, so proving it needs the ticks to happen; sleeping on
    // a loop that never fires froze the counter and asserted a per-tick
    // property while claiming a cross-tick one.
    for (let t = 0; t < 20; t++) await forceAnomalyTick(gateway);
    const { rows } = await pool.query<DeliveryRow>("SELECT delivery_attempts FROM anomaly WHERE id = $1", [anomaly.id]);
    expect(Number(rows[0].delivery_attempts)).toBeLessThanOrEqual(12);
  }, 15_000);

  /**
   * #47 review: a deployment that ran without a webhook holds its whole history
   * as undelivered with budget left (no webhook never counts as an attempt).
   * Configuring one must not page all of it; only what is still news.
   */
  it("redelivers a recent undelivered anomaly when a webhook appears, but not an old one", async () => {
    const insert = async (minutesAgo: number, market: string): Promise<string> => {
      const { rows } = await pool.query<{ id: string | number }>(
        `INSERT INTO anomaly (type, dedupe_key, detected_at, detail) VALUES ('market_stale', $1, $2, $3) RETURNING id`,
        [`market_stale:${market}`, new Date(clock.now().getTime() - minutesAgo * 60_000), { market }]
      );
      return String(rows[0].id);
    };
    const oldId = await insert(2 * 60, "X1-OLD");
    const recentId = await insert(10, "X1-RECENT");

    const gateway = app();
    for (let t = 0; t < 3; t++) await forceAnomalyTick(gateway);

    const sentIds = webhook.calls.map((c) => (JSON.parse(c.body) as { id: string }).id);
    expect(sentIds).toContain(recentId);
    expect(sentIds).not.toContain(oldId);
    const { rows } = await pool.query<DeliveryRow>("SELECT delivery_attempts, delivered_at FROM anomaly WHERE id = $1", [oldId]);
    expect(rows[0].delivered_at).toBeNull();
    expect(Number(rows[0].delivery_attempts)).toBe(0);
  }, 10_000);

  it("dedupes repeat firings of the same condition within the cooldown window", async () => {
    await pool.query(
      `INSERT INTO ship_task (ship_symbol, phase, failure_count, updated_at) VALUES ($1, 'EXTRACT', $2, $3)`,
      ["MINING-1", 5, clock.now()]
    );
    const gateway = app({ withMining: true });
    await waitForAnomaly(gateway, "consecutive_failures");
    // Real ticks with the condition still true: dedupe has to survive the loop
    // running again, which a sleep on a never-firing loop never tested.
    for (let t = 0; t < 5; t++) await forceAnomalyTick(gateway);

    const digest = await request(gateway).get("/api/automation/v1/anomalies/digest?windowMinutes=10080");
    const matching = digestAnomalies(digest).filter((a) => a.type === "consecutive_failures");
    expect(matching).toHaveLength(1); // only fired once despite the condition persisting across ticks
  }, 10_000);

  it("digest endpoint returns anomalies and notable events for the requested window, excluding routine mining ticks", async () => {
    await pool.query(`INSERT INTO event_log (occurred_at, type, detail) VALUES ($1, 'armed', '{}')`, [clock.now()]);
    await pool.query(`INSERT INTO event_log (occurred_at, type, detail) VALUES ($1, 'mining_extract', '{}')`, [clock.now()]);
    await pool.query(`INSERT INTO event_log (occurred_at, type, detail) VALUES ($1, 'mining_task_failed', '{}')`, [clock.now()]);
    // Outside the requested window.
    await pool.query(`INSERT INTO event_log (occurred_at, type, detail) VALUES ($1, 'armed', '{}')`, [
      new Date(clock.now().getTime() - 2 * 60 * 60 * 1000),
    ]);

    const gateway = app();
    const res = await request(gateway).get("/api/automation/v1/anomalies/digest?windowMinutes=60");
    expect(res.status).toBe(200);
    const eventTypes = digestEvents(res).map((e) => e.type);
    expect(eventTypes).toContain("armed");
    expect(eventTypes).toContain("mining_task_failed");
    expect(eventTypes).not.toContain("mining_extract"); // routine tick event, not notable
    expect(eventTypes.filter((t) => t === "armed")).toHaveLength(1); // the out-of-window one is excluded
  }, 10_000);

  it("has no /anomalies/digest route when anomaly detection isn't configured", async () => {
    const gateway = createTestApp(pool, clock);
    const res = await request(gateway).get("/api/automation/v1/anomalies/digest");
    expect(res.status).toBe(404);
  });
});
