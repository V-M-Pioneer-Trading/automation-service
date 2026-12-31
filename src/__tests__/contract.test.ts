import { databaseUrl } from "../testSupport/databaseUrl";
import { forceFleetTick } from "../testSupport/appHooks";
import http from "http";
import type { AddressInfo } from "net";
import request from "supertest";
import type { Pool } from "pg";
import { FakeClock } from "../testSupport/fakeClock";
import { createTestApp } from "../testSupport/createTestApp";
import { bearer } from "../testSupport/authTokens";
import { createPool, migrate } from "../db";
import { makeFlakyPool } from "../testSupport/flakyPool";
import { resetDatabase } from "../testSupport/resetDatabase";
import { copyShipBody, isCopyShipRead } from "../testSupport/copyShips";

function makeShip(overrides: Record<string, unknown> = {}) {
  return {
    symbol: "MINING-1",
    nav: {
      systemSymbol: "X1-TEST",
      waypointSymbol: "X1-TEST-MARKET",
      status: "DOCKED",
      route: { arrival: "2026-01-01T00:00:00Z" },
    },
    cooldown: { expiration: null },
    fuel: { current: 100, capacity: 100 },
    cargo: { units: 0, capacity: 5, inventory: [] as { symbol: string; units: number }[] },
    ...overrides,
  };
}

function makeContract(overrides: Record<string, unknown> = {}) {
  return {
    id: "CONTRACT-1",
    factionSymbol: "COSMIC",
    type: "PROCUREMENT",
    terms: {
      deadline: "2026-06-01T00:00:00Z",
      payment: { onAccepted: 1000, onFulfilled: 19000 },
      deliver: [{ tradeSymbol: "IRON_ORE", destinationSymbol: "X1-TEST-DEST", unitsRequired: 2, unitsFulfilled: 0 }],
    },
    accepted: false,
    fulfilled: false,
    expiration: "2026-07-01T00:00:00Z",
    deadlineToAccept: "2026-02-01T00:00:00Z",
    ...overrides,
  };
}

interface StubBody { symbol: string; units: number; waypointSymbol: string; tradeSymbol: string }
interface EventRow { type: string; detail: Record<string, unknown> }
interface TaskRow { taskKind: string; contractId: string | null; asteroidWaypoint: string | null; phase: string; waitingUntil: string | null }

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

describe("automation-service contract loop (meta#11)", () => {
  let pool: Pool;
  let clock: FakeClock;
  let ship: ReturnType<typeof makeShip>;
  let contracts: ReturnType<typeof makeContract>[];
  let purchasePrice = 5;
  let includeAsteroidField = false;
  let failPurchase = false;
  let refuseContractCalls = false;

  let agent: ReturnType<typeof startStubServer>;
  let fleet: ReturnType<typeof startStubServer>;
  let nav: ReturnType<typeof startStubServer>;
  let agentUrl: string, fleetUrl: string, navUrl: string;

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    // Scouting stays off: this file is about contracts winning (or losing) to
    // mining, and a third competing task kind would only obscure that.
    await resetDatabase(pool);
    clock = new FakeClock(new Date("2026-01-01T00:00:00Z"));
    ship = makeShip();
    contracts = [makeContract()];
    purchasePrice = 5;
    includeAsteroidField = false;
    failPurchase = false;
    refuseContractCalls = false;

    const contractById = (id: string | undefined) => {
      const found = contracts.find((c) => c.id === id);
      if (found === undefined) throw new Error(`no stub contract ${String(id)}`);
      return found;
    };

    agent = startStubServer((req, body, res) => {
      const parsed = (body.length > 0 ? JSON.parse(body) : undefined) as StubBody;
      // The stored copy's last reconcile: agent-service reconciles all the time (meta#606).
      if (req.url === "/copy" && req.method === "GET") { respondJson(res, 200, { lastReconciledAt: clock.now().toISOString(), latestDifferenceId: 0 }); return; }
      if (req.url === "/copy/agent" && req.method === "GET") {
        respondJson(res, 200, { credits: 100_000 });
      } else if (isCopyShipRead(req.method, req.url, "MINING-1")) {
        if (ship.nav.status === "IN_TRANSIT" && clock.now() >= new Date(ship.nav.route.arrival)) {
          ship.nav.status = "IN_ORBIT";
        }
        respondJson(res, 200, copyShipBody(req.url, ship));
      } else if (req.url === "/copy/contracts" && req.method === "GET") {
        respondJson(res, 200, contracts);
      } else if (req.url?.match(/^\/contracts\/[\w-]+\/accept$/) && req.method === "POST") {
        const id = req.url.split("/")[2];
        const contract = contractById(id);
        contract.accepted = true;
        respondJson(res, 200, { agent: { credits: 100_000 - contract.terms.payment.onAccepted }, contract });
      } else if (req.url?.match(/^\/contracts\/[\w-]+\/fulfill$/) && req.method === "POST") {
        if (refuseContractCalls) {
          respondJson(res, 400, { error: { message: "Contract has already been fulfilled." } });
          return;
        }
        const id = req.url.split("/")[2];
        const contract = contractById(id);
        contract.fulfilled = true;
        respondJson(res, 200, { agent: { credits: 100_000 + contract.terms.payment.onFulfilled }, contract });
      } else if (req.url === "/ships/MINING-1/purchase") {
        if (failPurchase) {
          // The game refusing the purchase (not enough credits, market gone),
          // which is what "this contract target is not working out" looks
          // like. A 5xx would be an outage and must not burn the retry budget.
          respondJson(res, 400, { error: { message: "Market does not sell IRON_ORE." } });
          return;
        }
        const existing = ship.cargo.inventory.find((i) => i.symbol === parsed.symbol);
        if (existing) existing.units += parsed.units;
        else ship.cargo.inventory.push({ symbol: parsed.symbol, units: parsed.units });
        ship.cargo.units += parsed.units;
        respondJson(res, 200, { data: { transaction: { totalPrice: parsed.units * purchasePrice } } });
      } else {
        respondJson(res, 404, { error: "unhandled: " + String(req.url) });
      }
    });

    fleet = startStubServer((req, body, res) => {
      const parsed = (body.length > 0 ? JSON.parse(body) : undefined) as StubBody;
      if (req.url === "/ships/MINING-1/orbit") {
        ship.nav.status = "IN_ORBIT";
        respondJson(res, 200, { data: { nav: ship.nav } });
      } else if (req.url === "/ships/MINING-1/dock") {
        ship.nav.status = "DOCKED";
        respondJson(res, 200, { data: { nav: ship.nav } });
      } else if (req.url === "/ships/MINING-1/navigate") {
        ship.nav.status = "IN_TRANSIT";
        ship.nav.waypointSymbol = parsed.waypointSymbol;
        ship.nav.route = { arrival: new Date(clock.now().getTime() + 1000).toISOString() };
        respondJson(res, 200, { data: { nav: ship.nav } });
      } else if (req.url?.match(/^\/contracts\/[\w-]+\/deliver$/)) {
        if (refuseContractCalls) {
          respondJson(res, 400, { error: { message: "Contract terms are already met." } });
          return;
        }
        const item = ship.cargo.inventory.find((i) => i.symbol === parsed.tradeSymbol);
        if (item !== undefined) {
          item.units -= parsed.units;
          ship.cargo.units -= parsed.units;
        }
        respondJson(res, 200, { data: { contract: {} } });
      } else {
        respondJson(res, 404, { error: "unhandled: " + String(req.url) });
      }
    });

    nav = startStubServer((req, _body, res) => {
      if (req.url === "/systems") { respondJson(res, 200, { data: [{ symbol: "X1-TEST", charted: true }], total: 1 }); return; } // meta#198: the planner plans only in a charted system
      if (req.url === "/systems/X1-TEST/waypoints") {
        const waypoints = [
          { symbol: "X1-TEST-MARKET", type: "PLANET", x: 0, y: 0, traits: [{ symbol: "MARKETPLACE" }] },
          { symbol: "X1-TEST-DEST", type: "PLANET", x: 20, y: 0, traits: [] },
        ];
        if (includeAsteroidField) {
          waypoints.push({ symbol: "X1-TEST-BELT", type: "ASTEROID_FIELD", x: 5, y: 0, traits: [] });
        }
        respondJson(res, 200, { data: waypoints });
      } else if (req.url === "/systems/X1-TEST/markets") {
        respondJson(res, 200, { markets: [{ symbol: "X1-TEST-MARKET", exchange: [{ symbol: "FUEL" }], tradeGoods: [{ symbol: "IRON_ORE", sellPrice: 3, purchasePrice }] }] });
      } else if (req.url?.split("?")[0] === "/waypoints/X1-TEST-MARKET/market") {
        respondJson(res, 200, { symbol: "X1-TEST-MARKET", exchange: [{ symbol: "FUEL" }], tradeGoods: [{ symbol: "IRON_ORE", sellPrice: 3, purchasePrice }] });
      } else {
        respondJson(res, 404, { error: "unhandled: " + String(req.url) });
      }
    });

    await Promise.all([
      new Promise<void>((r) => agent.server.listen(0, r)),
      new Promise<void>((r) => fleet.server.listen(0, r)),
      new Promise<void>((r) => nav.server.listen(0, r)),
    ]);
    agentUrl = `http://127.0.0.1:${String((agent.server.address() as AddressInfo).port)}`;
    fleetUrl = `http://127.0.0.1:${String((fleet.server.address() as AddressInfo).port)}`;
    navUrl = `http://127.0.0.1:${String((nav.server.address() as AddressInfo).port)}`;
  });

  let gateways: ReturnType<typeof createTestApp>[] = [];
  afterEach(async () => {
    await Promise.all(gateways.map((g) => request(g).post("/api/automation/v1/autopilot/abort").set("Authorization", bearer())));
    gateways = [];
    await Promise.all([
      new Promise<void>((r) => agent.server.close(() => { r(); })),
      new Promise<void>((r) => fleet.server.close(() => { r(); })),
      new Promise<void>((r) => nav.server.close(() => { r(); })),
    ]);
  });

  const app = () => {
    const gateway = createTestApp(pool, clock, {
      agentServiceUrl: agentUrl,
      fleetServiceUrl: fleetUrl,
      navigationServiceUrl: navUrl,
      marketServiceUrl: navUrl,
      schedulerIntervalMs: 100_000, // never fires on its own; forceFleetTick drives every tick
      replanIntervalMs: 300_000,
    });
    gateways.push(gateway);
    return gateway;
  };

  /** Run the fleet loop exactly `times`, in place of sleeping and hoping. */
  const tick = async (gateway: ReturnType<typeof createTestApp>, times = 1) => {
    for (let t = 0; t < times; t++) await forceFleetTick(gateway);
  };

  const waitForEvent = async (gateway: ReturnType<typeof createTestApp>, type: string, maxTicks = 200) => {
    for (let tick = 0; tick <= maxTicks; tick++) {
      const res = await request(gateway).get("/api/automation/v1/autopilot/events?limit=100");
      const found = (res.body as { events: EventRow[] }).events.find((e) => e.type === type);
      if (found !== undefined) return found;
      await forceFleetTick(gateway);
    }
    throw new Error(`timed out waiting for event ${type}`);
  };

  const waitForTaskPhase = async (gateway: ReturnType<typeof createTestApp>, phase: string, maxTicks = 200) => {
    for (let tick = 0; tick <= maxTicks; tick++) {
      const res = await request(gateway).get("/api/automation/v1/autopilot/ships/MINING-1");
      const body = res.body as { task: TaskRow };
      if (res.status === 200 && body.task.phase === phase) return body.task;
      await forceFleetTick(gateway);
    }
    throw new Error(`timed out waiting for phase ${phase}`);
  };

  const waitForWaiting = async (gateway: ReturnType<typeof createTestApp>, maxTicks = 200) => {
    for (let tick = 0; tick <= maxTicks; tick++) {
      const res = await request(gateway).get("/api/automation/v1/autopilot/ships/MINING-1");
      const body = res.body as { task: TaskRow };
      if (res.status === 200 && body.task.waitingUntil !== null) return body.task;
      await forceFleetTick(gateway);
    }
    throw new Error("timed out waiting for a wait to be set");
  };

  it("declines an unprofitable contract and logs the evaluation without accepting it", async () => {
    // Procurement dominates payment: 2 units * 5000/unit = 10000 >> 20000 total payment isn't
    // even close once travel is added — flip it: make the good absurdly expensive.
    purchasePrice = 50_000;

    const gateway = app();
    await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});

    const evaluated = await waitForEvent(gateway, "contract_evaluated");
    expect(evaluated.detail.accepted).toBe(false);
    expect(evaluated.detail.contractId).toBe("CONTRACT-1");
    expect(evaluated.detail.expectedProfit).toBeLessThan(0);

    await tick(gateway, 3);
    expect(agent.calls.some((c) => c.url === "/contracts/CONTRACT-1/accept")).toBe(false);
  }, 20_000);

  it("accepts a profitable contract, procures, delivers, and fulfills it without operator input", async () => {
    const gateway = app();
    await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});

    const evaluated = await waitForEvent(gateway, "contract_evaluated");
    expect(evaluated.detail.accepted).toBe(true);
    await waitForEvent(gateway, "contract_accepted");
    expect(agent.calls.some((c) => c.url === "/contracts/CONTRACT-1/accept")).toBe(true);

    // Assignment: the only accepted contract should win (no mining field configured).
    // The ship starts at the procurement market, so CONTRACT_TRAVEL_TO_MARKET
    // resolves to "arrived" on its very first tick — too narrow a window to
    // reliably poll for — so wait straight through to CONTRACT_PURCHASE.
    await waitForTaskPhase(gateway, "CONTRACT_PURCHASE");
    await waitForEvent(gateway, "contract_purchase");
    expect(ship.cargo.inventory.find((i) => i.symbol === "IRON_ORE")?.units).toBe(2);

    await waitForTaskPhase(gateway, "CONTRACT_TRAVEL_TO_DESTINATION");
    await waitForWaiting(gateway);
    clock.advance(2000);
    await waitForTaskPhase(gateway, "CONTRACT_DELIVER");

    await waitForEvent(gateway, "contract_deliver");
    await waitForTaskPhase(gateway, "TRAVEL_TO_ASTEROID"); // fulfilled -> handed back to mining

    expect(agent.calls.some((c) => c.url === "/contracts/CONTRACT-1/fulfill")).toBe(true);

    const finalTask = await request(gateway).get("/api/automation/v1/autopilot/ships/MINING-1").then((r) => (r.body as { task: TaskRow }).task);
    expect(finalTask.taskKind).toBe("mining");
    expect(finalTask.contractId).toBeNull();
  }, 20_000);

  /**
   * A contract's expected profit is frozen at discovery — it depends on market
   * prices the decision has not re-read. Its *cycle time* must not be, because
   * mining is always scored on the current calibration: a contract evaluated
   * on a cold fleet at the prior speed used to be compared against mining
   * scores that had since doubled, so the comparison was half-fresh and
   * half-stale in a way that systematically favoured whichever arm the model
   * had moved under.
   */
  it("re-times an accepted contract under the current model instead of scoring it at discovery-time speed", async () => {
    const gateway = app();
    await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});
    await waitForEvent(gateway, "contract_accepted");

    const { rows } = await pool.query<{ cycle_hours: string; travel_distance: string }>("SELECT cycle_hours, travel_distance FROM contract WHERE contract_id = $1", ["CONTRACT-1"]);
    const frozenHours = Number(rows[0].cycle_hours);
    const distance = Number(rows[0].travel_distance);
    expect(distance).toBeGreaterThan(0); // the route is on record, not just the hours it implied

    // Time the same route the way the planner now does, at a speed the fleet
    // has since measured to be twice the prior.
    await request(gateway)
      .put("/api/automation/v1/planner/knobs/travel.speedUnitsPerHourPrior")
      .set("Authorization", bearer())
      .send({ value: 60 });

    const modelRes = await request(gateway).get("/api/automation/v1/planner/model");
    const speed = (modelRes.body as { model: { speedUnitsPerHour: number } }).model.speedUnitsPerHour;
    expect(speed).toBe(60);

    // 0.1h is cycle.transactOverheadHoursPrior: a contract docks and transacts,
    // it never surveys or extracts, so it is not charged the mining overhead.
    const retimed = distance / speed + 0.1;
    expect(retimed).toBeLessThan(frozenHours);
  }, 20_000);

  it("a contract task wins assignment over mining when it scores higher", async () => {
    includeAsteroidField = true; // mining's flat mine.expectedCreditsPerCycle default is 5000/cycle
    // Contract's default fixture pays 20000 total for 2 cheap units — should trounce mining's flat estimate.

    const gateway = app();
    await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});

    await waitForEvent(gateway, "contract_accepted");
    // Waits until the assigned task is a contract — CONTRACT_TRAVEL_TO_MARKET
    // itself resolves within one tick (the ship starts at the procurement
    // market), too narrow a window to poll for reliably.
    const task = await waitForTaskPhase(gateway, "CONTRACT_PURCHASE");
    expect(task.taskKind).toBe("contract");
    expect(task.asteroidWaypoint).toBeNull();

    const assignmentEvent = await waitForEvent(gateway, "planner_assignment");
    expect(assignmentEvent.detail.contractId).toBe("CONTRACT-1");
    expect(assignmentEvent.detail.contractScore).toBeGreaterThan(assignmentEvent.detail.miningScore as number);
  }, 20_000);

  it("resumes a contract task from its persisted phase after a restart instead of restarting it", async () => {
    const firstRun = app();
    await request(firstRun).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});
    await waitForTaskPhase(firstRun, "CONTRACT_PURCHASE");
    await waitForEvent(firstRun, "contract_purchase");
    await waitForTaskPhase(firstRun, "CONTRACT_TRAVEL_TO_DESTINATION");
    await request(firstRun).post("/api/automation/v1/autopilot/abort").set("Authorization", bearer());

    const callsBeforeRestart = agent.calls.length;

    const restarted = app();
    await request(restarted).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});

    const task = await request(restarted).get("/api/automation/v1/autopilot/ships/MINING-1").then((r) => (r.body as { task: TaskRow }).task);
    expect(task.phase).toBe("CONTRACT_TRAVEL_TO_DESTINATION"); // resumed, not reset to CONTRACT_TRAVEL_TO_MARKET

    // The restarted app has to actually run for "did it re-buy?" to mean
    // anything; sleeping left the resume path unexecuted.
    await tick(restarted, 5);
    const rePurchased = agent.calls.slice(callsBeforeRestart).some((c) => c.url === "/ships/MINING-1/purchase");
    expect(rePurchased).toBe(false); // never re-buys what an earlier run already procured
  }, 20_000);

  it("meta#27: a contract task failing before any purchase reassigns instead of retrying forever", async () => {
    // Shrink the retry budget to 1 so a single failure is enough to trigger
    // reassignment within the test timeout, and fail every purchase attempt
    // from the start — the ship starts docked at the procurement market, so
    // assignment resolves straight to CONTRACT_PURCHASE within a tick or two,
    // too narrow a window to reliably set these up afterward.
    const gateway = app();
    await request(gateway).put("/api/automation/v1/planner/knobs/mine.failureRetryLimit").set("Authorization", bearer()).send({ value: 1 });
    failPurchase = true;

    await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});

    // Pre-fix, cargoAtStake was always true for a contract task (tradeSymbol is
    // set at assignment time, not after a purchase), so this never fires and
    // the test times out retrying CONTRACT_PURCHASE forever.
    await waitForEvent(gateway, "mining_task_failed");

    const finalTask = await request(gateway).get("/api/automation/v1/autopilot/ships/MINING-1").then((r) => (r.body as { task: TaskRow }).task);
    expect(finalTask.taskKind).toBe("mining"); // reassigned away, not stuck retrying forever
    expect(finalTask.contractId).toBeNull();

    const { rows } = await pool.query<{ status: string }>("SELECT status FROM contract WHERE contract_id = $1", ["CONTRACT-1"]);
    expect(rows[0].status).toBe("accepted"); // released back to the pool, not left "assigned"
  }, 20_000);

  it("meta#29: an empty cargo hold at delivery time redirects to re-procure instead of delivering 0 units", async () => {
    const gateway = app();
    await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});

    await waitForEvent(gateway, "contract_purchase");
    expect(ship.cargo.inventory.find((i) => i.symbol === "IRON_ORE")?.units).toBe(2);

    await waitForTaskPhase(gateway, "CONTRACT_TRAVEL_TO_DESTINATION");
    // Simulate the contract good vanishing from cargo before delivery (an
    // accidental sell, or a different good was extracted) — by the time the
    // ship reaches CONTRACT_DELIVER, it's holding none of what the contract wants.
    ship.cargo.inventory = [];
    ship.cargo.units = 0;
    clock.advance(200_000); // past the purchase's settle time (meta#606)

    await waitForWaiting(gateway);
    clock.advance(2000);
    await waitForTaskPhase(gateway, "CONTRACT_DELIVER");

    // Pre-fix, this dispatches deliver with units: 0 — an API error or a
    // silent no-op, neither of which makes progress.
    const skipped = await waitForEvent(gateway, "contract_deliver_skipped");
    expect(skipped.detail.reason).toBe("cargo hold has none of the contract good");

    const task = await request(gateway).get("/api/automation/v1/autopilot/ships/MINING-1").then((r) => (r.body as { task: TaskRow }).task);
    expect(task.phase).toBe("CONTRACT_TRAVEL_TO_MARKET"); // sent back to re-procure, not stuck on 0-unit delivers

    expect(fleet.calls.some((c) => /^\/contracts\/[\w-]+\/deliver$/.exec(c.url))).toBe(false); // deliver never actually dispatched
  }, 20_000);

  it("meta#30: a crash between marking a contract assigned and saving ship_task rolls back instead of orphaning it", async () => {
    const flakyPool = makeFlakyPool(pool, (sql) => sql.includes("UPDATE ship_task"));
    const gateway = createTestApp(flakyPool, clock, {
      agentServiceUrl: agentUrl,
      fleetServiceUrl: fleetUrl,
      navigationServiceUrl: navUrl,
      marketServiceUrl: navUrl,
      schedulerIntervalMs: 100_000, // never fires on its own; forceFleetTick drives every tick
      replanIntervalMs: 300_000,
    });
    gateways.push(gateway);

    await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});

    // First assignment attempt hits the simulated failure between the two
    // writes and rolls back — logged, not left half-applied.
    await waitForEvent(gateway, "mining_tick_error");

    // Pre-fix, the first write (contract -> "assigned") had already committed
    // on its own before the second write failed — contracts.listAccepted()
    // only returns status "accepted", so an "assigned"-but-orphaned contract
    // is invisible to the planner forever and this next line times out.
    await waitForTaskPhase(gateway, "CONTRACT_PURCHASE");

    const { rows } = await pool.query<{ status: string }>("SELECT status FROM contract WHERE contract_id = $1", ["CONTRACT-1"]);
    expect(rows[0].status).toBe("assigned");
  }, 20_000);

  it("meta#31: a missing contract row surfaces a descriptive error instead of a bare null-deref", async () => {
    const gateway = app();
    await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});

    await waitForTaskPhase(gateway, "CONTRACT_PURCHASE"); // contract assigned, row exists

    // Simulate a missing contract row (manual deletion, migration error) while
    // ship_task still points at it.
    await pool.query("DELETE FROM contract WHERE contract_id = $1", ["CONTRACT-1"]);

    // The descriptive text goes to the container log; the public event says
    // only that our own code threw (#45).
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const failure = await waitForEvent(gateway, "mining_tick_error");
      expect(failure.detail.request).toBe("Error");
      expect(failure.detail.failureKind).toBe("internal");
      const logged = consoleError.mock.calls.map((args: unknown[]) => args.map(String).join(" ")).join("\n");
      expect(logged).toContain("CONTRACT-1");
      expect(logged).toContain("not found");
    } finally {
      consoleError.mockRestore();
    }

    // The gateway must still be responsive — an escaped null-deref would have
    // thrown the same either way (both are caught by tick()'s outer catch), so
    // this mainly guards that the error path stays this descriptive.
    const status = await request(gateway).get("/api/automation/v1/autopilot/status");
    expect(status.status).toBe(200);
  }, 20_000);

  it("meta#28: a DB write failure after a successful accept is reconciled on a later tick instead of orphaning the contract", async () => {
    const flakyPool = makeFlakyPool(pool, (sql) => sql.includes("INSERT INTO contract"));
    const gateway = createTestApp(flakyPool, clock, {
      agentServiceUrl: agentUrl,
      fleetServiceUrl: fleetUrl,
      navigationServiceUrl: navUrl,
      marketServiceUrl: navUrl,
      schedulerIntervalMs: 100_000, // never fires on its own; forceFleetTick drives every tick
      replanIntervalMs: 300_000,
    });
    gateways.push(gateway);

    await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});

    // First tick: acceptContract succeeds upstream (contract.accepted flips to
    // true in the fixture) but the following repo.record insert is the
    // simulated failure — logged, not crashed, and not yet locally recorded.
    await waitForEvent(gateway, "contract_discovery_error");
    expect(agent.calls.filter((c) => c.url === "/contracts/CONTRACT-1/accept")).toHaveLength(1);

    // A later tick reconciles it: sees accepted:true upstream with no local
    // row, re-evaluates for a real procurement market, and records it directly
    // — without calling acceptContract again (unseen filtering already
    // excludes accepted:true contracts, so a naive re-accept-and-catch-409
    // approach would never even fire).
    await waitForEvent(gateway, "contract_reconciled");
    expect(agent.calls.filter((c) => c.url === "/contracts/CONTRACT-1/accept")).toHaveLength(1); // still never re-accepted

    const { rows } = await pool.query<{ status: string; procurement_market: string | null }>("SELECT status, procurement_market FROM contract WHERE contract_id = $1", ["CONTRACT-1"]);
    expect(rows).toHaveLength(1);
    // "accepted" (just reconciled) or already "assigned" (the scheduler's next
    // tick can win the race and assign it before this query runs) — either way
    // it's no longer the missing row the bug left behind.
    expect(["accepted", "assigned"]).toContain(rows[0].status);
    expect(rows[0].procurement_market).not.toBeNull();

    // Now assignable, same as any other accepted contract — proves the full
    // recovery end to end regardless of which status was observed above.
    await waitForTaskPhase(gateway, "CONTRACT_PURCHASE");
  }, 20_000);

  describe("meta#279: units owed follow the game, the claim is guarded", () => {
    const base = "/api/automation/v1/autopilot";
    const options = () => ({
      agentServiceUrl: agentUrl,
      fleetServiceUrl: fleetUrl,
      navigationServiceUrl: navUrl,
      marketServiceUrl: navUrl,
      schedulerIntervalMs: 100_000,
      replanIntervalMs: 300_000,
    });

    /** A contract the game lists as accepted with `fulfilled` of `required` delivered, and the row this service holds for it. */
    const seedRow = async (status: string, unitsRequired: number, game: { required: number; fulfilled: number; fulfilledFlag?: boolean }) => {
      contracts = [
        makeContract({
          id: "C-1",
          accepted: true,
          fulfilled: game.fulfilledFlag ?? false,
          terms: {
            deadline: "2026-06-01T00:00:00Z",
            payment: { onAccepted: 1000, onFulfilled: 19000 },
            deliver: [{ tradeSymbol: "IRON_ORE", destinationSymbol: "X1-TEST-DEST", unitsRequired: game.required, unitsFulfilled: game.fulfilled }],
          },
        }),
      ];
      await pool.query(
        `INSERT INTO contract (contract_id, trade_symbol, destination_waypoint, units_required, total_payment, status,
                               expected_profit, cycle_hours, travel_distance, procurement_market, evaluated_at)
         VALUES ('C-1', 'IRON_ORE', 'X1-TEST-DEST', $1, 20000, $2, 5000, 1, 20, 'X1-TEST-MARKET', now())`,
        [unitsRequired, status]
      );
    };
    const seedTask = (phase: string, unitsDelivered: number) =>
      pool.query(
        `INSERT INTO ship_task (ship_symbol, task_kind, phase, contract_id, trade_symbol, market_waypoint,
                                destination_waypoint, units_delivered, updated_at)
         VALUES ('MINING-1', 'contract', $1, 'C-1', 'IRON_ORE', 'X1-TEST-MARKET', 'X1-TEST-DEST', $2, now())`,
        [phase, unitsDelivered]
      );
    const contractRow = async () =>
      (await pool.query<{ status: string; units_required: number }>("SELECT status, units_required FROM contract WHERE contract_id = 'C-1'")).rows[0];
    const taskRow = async () =>
      (await pool.query<{ contract_id: string | null; units_delivered: number }>("SELECT contract_id, units_delivered FROM ship_task")).rows[0];
    const arm = (g: ReturnType<typeof createTestApp>) => request(g).post(`${base}/arm`).set("Authorization", bearer()).send({});
    const retryLimitOne = (g: ReturnType<typeof createTestApp>) =>
      request(g).put("/api/automation/v1/planner/knobs/mine.failureRetryLimit").set("Authorization", bearer()).send({ value: 1 });

    it("T1: a hand delivery between take and back is counted: the reassigned contract owes the game's remaining units", async () => {
      await seedRow("assigned", 30, { required: 30, fulfilled: 10 });
      await seedTask("CONTRACT_DELIVER", 10);
      const gateway = app();
      await arm(gateway);
      await request(gateway).post(`${base}/ships/MINING-1/manual`).set("Authorization", bearer()).send({});
      expect(await contractRow()).toEqual({ status: "accepted", units_required: 20 }); // the task's own 10, released

      contracts[0].terms.deliver[0].unitsFulfilled = 20; // the operator delivered 10 more by hand
      await request(gateway).post(`${base}/ships/MINING-1/autopilot`).set("Authorization", bearer()).send({});
      await tick(gateway, 2);

      expect((await contractRow()).units_required).toBe(10); // main: 20, and the ship then over-delivers
      expect((await taskRow()).contract_id).toBe("C-1");
      const bought = agent.calls.filter((c) => c.url === "/ships/MINING-1/purchase").map((c) => (JSON.parse(c.body) as StubBody).units);
      expect(bought.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(10);
    }, 20_000);

    it("T2: an abandoned contract task releases the contract owing only what is left", async () => {
      await seedRow("assigned", 10, { required: 10, fulfilled: 4 });
      await seedTask("CONTRACT_PURCHASE", 4);
      failPurchase = true;
      const gateway = app();
      await retryLimitOne(gateway);
      await arm(gateway);
      await waitForEvent(gateway, "mining_task_failed");
      expect(await contractRow()).toEqual({ status: "accepted", units_required: 6 }); // main: 10, the next ship re-buys the delivered 4
      expect(await taskRow()).toEqual({ contract_id: null, units_delivered: 0 });
    }, 20_000);

    it("T2: a failure after the release rolls the release back with the task save", async () => {
      await seedRow("assigned", 10, { required: 10, fulfilled: 4 });
      await seedTask("CONTRACT_PURCHASE", 4);
      failPurchase = true;
      const hits: string[] = [];
      // ShipTaskRepo.save is the only statement that sets task_kind; the failed ticks before it use recordFailure.
      const flakyPool = makeFlakyPool(pool, (sql) => {
        if (sql.includes("SET task_kind")) hits.push(sql);
        return sql.includes("SET task_kind");
      });
      const gateway = createTestApp(flakyPool, clock, options());
      gateways.push(gateway);
      await retryLimitOne(gateway);
      await arm(gateway);
      for (let i = 0; i < 20 && hits.length === 0; i++) await forceFleetTick(gateway);
      expect(hits).toHaveLength(1);
      expect(await contractRow()).toEqual({ status: "assigned", units_required: 10 }); // main: already released
      expect(await taskRow()).toEqual({ contract_id: "C-1", units_delivered: 4 });
    }, 20_000);

    it("T3: a contract fulfilled by hand is marked fulfilled and never holds the ship at CONTRACT_FULFILL", async () => {
      await seedRow("accepted", 0, { required: 2, fulfilled: 2, fulfilledFlag: true });
      const gateway = app();
      await arm(gateway);
      await tick(gateway, 4);
      expect((await contractRow()).status).toBe("fulfilled"); // main: assigned, then fulfil is called
      expect(agent.calls.some((c) => c.url === "/contracts/C-1/fulfill")).toBe(false);
      expect((await taskRow()).contract_id).toBeNull();
    }, 20_000);

    it("T3: a contract owing 0 that the game does not show as fulfilled still goes to CONTRACT_FULFILL (meta#191)", async () => {
      await seedRow("accepted", 0, { required: 2, fulfilled: 2 });
      const gateway = app();
      await arm(gateway);
      await tick(gateway, 3);
      expect(agent.calls.filter((c) => c.url === "/contracts/C-1/fulfill")).toHaveLength(1);
    }, 20_000);

    it("T5: a row refreshed to fulfilled between the planner's read and the claim is not resurrected", async () => {
      await seedRow("accepted", 4, { required: 4, fulfilled: 0 });
      let raced = false;
      const racingPool = new Proxy(pool, {
        get(target, prop, receiver) {
          if (prop !== "query") return Reflect.get(target, prop, receiver) as unknown;
          return async (...args: unknown[]) => {
            const result = await (target.query.bind(target) as (...a: unknown[]) => Promise<unknown>)(...args);
            if (!raced && typeof args[0] === "string" && args[0].includes("FROM contract WHERE status = 'accepted'")) {
              raced = true;
              await target.query("UPDATE contract SET status = 'fulfilled' WHERE contract_id = 'C-1'");
            }
            return result;
          };
        },
      });
      const gateway = createTestApp(racingPool, clock, options());
      gateways.push(gateway);
      await arm(gateway);
      await tick(gateway, 1);
      expect(raced).toBe(true);
      expect((await contractRow()).status).toBe("fulfilled"); // main: assigned again
      expect((await taskRow()).contract_id).toBeNull();
    }, 20_000);

    it("T6: an idle tick that discovers nothing new reads the stored contracts for discovery and for the assignment, and makes no request beyond the ones it made before", async () => {
      await seedRow("accepted", 2, { required: 2, fulfilled: 0 });
      const gateway = app();
      await arm(gateway);
      const seen = () => agent.calls.length + fleet.calls.length + nav.calls.length;
      const before = { agent: agent.calls.length, fleet: fleet.calls.length, nav: nav.calls.length };
      await tick(gateway, 1);
      expect(seen()).toBeGreaterThan(0);
      const log = [
        ...agent.calls.slice(before.agent).map((c) => `agent ${c.method} ${c.url}`),
        ...fleet.calls.slice(before.fleet).map((c) => `fleet ${c.method} ${c.url}`),
        ...nav.calls.slice(before.nav).map((c) => `nav ${c.method} ${c.url}`),
      ].sort();
      expect(log.filter((l) => l === "agent GET /copy/contracts")).toHaveLength(3); // meta#473: an accepted row is judged by the copy; meta#511: and whether the game holds a contract
      expect(log).toEqual(EXPECTED_IDLE_TICK_REQUESTS);
    }, 20_000);
  });

  describe("meta#304: a contract settled by hand while its task runs", () => {
    const base = "/api/automation/v1/autopilot";
    const seedRow = async (unitsRequired: number, game: { required: number; fulfilled: number; fulfilledFlag?: boolean }) => {
      contracts = [
        makeContract({
          id: "C-1",
          accepted: true,
          fulfilled: game.fulfilledFlag ?? false,
          terms: {
            deadline: "2026-06-01T00:00:00Z",
            payment: { onAccepted: 1000, onFulfilled: 19000 },
            deliver: [{ tradeSymbol: "IRON_ORE", destinationSymbol: "X1-TEST-DEST", unitsRequired: game.required, unitsFulfilled: game.fulfilled }],
          },
        }),
      ];
      await pool.query(
        `INSERT INTO contract (contract_id, trade_symbol, destination_waypoint, units_required, total_payment, status,
                               expected_profit, cycle_hours, travel_distance, procurement_market, evaluated_at)
         VALUES ('C-1', 'IRON_ORE', 'X1-TEST-DEST', $1, 20000, 'assigned', 5000, 1, 20, 'X1-TEST-MARKET', now())`,
        [unitsRequired]
      );
    };
    const seedTask = (phase: string, unitsDelivered: number) => {
      if (phase === "CONTRACT_DELIVER" || phase === "CONTRACT_FULFILL") ship.nav.waypointSymbol = "X1-TEST-DEST"; // where they work (meta#457)
      return pool.query(
        `INSERT INTO ship_task (ship_symbol, task_kind, phase, contract_id, trade_symbol, market_waypoint,
                                destination_waypoint, units_delivered, updated_at)
         VALUES ('MINING-1', 'contract', $1, 'C-1', 'IRON_ORE', 'X1-TEST-MARKET', 'X1-TEST-DEST', $2, now())`,
        [phase, unitsDelivered]
      );
    };
    const contractRow = async () =>
      (await pool.query<{ status: string; units_required: number }>("SELECT status, units_required FROM contract WHERE contract_id = 'C-1'")).rows[0];
    const taskRow = async () =>
      (await pool.query<{ contract_id: string | null; phase: string; failure_count: number }>("SELECT contract_id, phase, failure_count FROM ship_task")).rows[0];
    const eventsOf = async (type: string) =>
      (await pool.query<{ detail: Record<string, unknown> }>("SELECT detail FROM event_log WHERE type = $1", [type])).rows;
    const arm = (g: ReturnType<typeof createTestApp>) => request(g).post(`${base}/arm`).set("Authorization", bearer()).send({});
    const copyReads = () => agent.calls.filter((c) => c.url === "/copy/contracts").length;
    const holdIron = (units: number) => {
      ship.cargo.inventory = [{ symbol: "IRON_ORE", units }];
      ship.cargo.units = units;
    };

    it("a fulfil the game refuses on a contract it fulfilled ends the task and marks the row fulfilled", async () => {
      await seedRow(2, { required: 2, fulfilled: 2, fulfilledFlag: true });
      await seedTask("CONTRACT_FULFILL", 2);
      refuseContractCalls = true;
      const gateway = app();
      await arm(gateway);
      await tick(gateway, 3);
      expect((await contractRow()).status).toBe("fulfilled"); // main: assigned, the ship retries the fulfil
      expect((await taskRow()).contract_id).toBeNull();
      expect(await eventsOf("mining_tick_error")).toHaveLength(0);
      expect(agent.calls.filter((c) => c.url === "/contracts/C-1/fulfill")).toHaveLength(1);
      expect((await eventsOf("contract_reconciled")).map((e) => e.detail.reason)).toEqual(["fulfilled in the game"]);
    }, 20_000);

    it("a deliver the game refuses on a contract it shows fully delivered moves the task to CONTRACT_FULFILL", async () => {
      await seedRow(4, { required: 4, fulfilled: 4 });
      await seedTask("CONTRACT_DELIVER", 2);
      holdIron(2);
      refuseContractCalls = true;
      const gateway = app();
      await arm(gateway);
      await tick(gateway, 1);
      expect(await taskRow()).toMatchObject({ phase: "CONTRACT_FULFILL", failure_count: 0 });
      expect((await contractRow()).status).toBe("assigned");
      refuseContractCalls = false;
      await tick(gateway, 1);
      expect(agent.calls.filter((c) => c.url === "/contracts/C-1/fulfill")).toHaveLength(1);
    }, 20_000);

    it("a deliver the game refuses on a contract it shows partly delivered lowers what is owed, and the next deliver sends no more", async () => {
      await seedRow(6, { required: 6, fulfilled: 4 }); // the task delivered 1; the operator delivered 3; 2 are left
      await seedTask("CONTRACT_DELIVER", 1);
      holdIron(5);
      refuseContractCalls = true;
      const gateway = app();
      await arm(gateway);
      await tick(gateway, 1);
      expect(await contractRow()).toEqual({ status: "assigned", units_required: 3 }); // own 1 + the game's 2
      expect((await taskRow()).failure_count).toBe(0);
      refuseContractCalls = false;
      await tick(gateway, 1);
      const sent = fleet.calls.filter((c) => c.url === "/contracts/C-1/deliver").map((c) => (JSON.parse(c.body) as StubBody).units);
      expect(sent.at(-1)).toBe(2); // main: 5, whatever the hold has
    }, 20_000);

    it("a refusal while the copy shows nothing new still counts as a failure", async () => {
      await seedRow(4, { required: 4, fulfilled: 1 }); // the task's own unit, no more
      await seedTask("CONTRACT_DELIVER", 1);
      holdIron(2);
      refuseContractCalls = true;
      const gateway = app();
      await arm(gateway);
      await tick(gateway, 1);
      expect((await taskRow()).failure_count).toBe(1);
      expect(await contractRow()).toEqual({ status: "assigned", units_required: 4 });
      expect(await eventsOf("mining_tick_error")).toHaveLength(1);
    }, 20_000);

    it("a copy read that fails still counts the original failure", async () => {
      await seedRow(2, { required: 2, fulfilled: 2, fulfilledFlag: true });
      await seedTask("CONTRACT_FULFILL", 2);
      refuseContractCalls = true;
      const gateway = app();
      await arm(gateway);
      const original = agent.server.listeners("request")[0] as (req: http.IncomingMessage, res: http.ServerResponse) => void;
      agent.server.removeAllListeners("request");
      agent.server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
        if (req.url === "/copy/contracts" && req.method === "GET") {
          req.resume();
          respondJson(res, 500, { error: "down" });
          return;
        }
        original(req, res);
      });
      await tick(gateway, 1);
      expect((await taskRow()).failure_count).toBe(1);
      expect((await contractRow()).status).toBe("assigned");
      expect(await eventsOf("mining_tick_error")).toHaveLength(1);
    }, 20_000);

    it("a successful contract tick reads no copy", async () => {
      await seedRow(2, { required: 2, fulfilled: 0 });
      await seedTask("CONTRACT_DELIVER", 0);
      holdIron(2);
      const gateway = app();
      // Nor does the rule that asks for a contract read anything (meta#511).
      await pool.query("UPDATE knob SET value = 0 WHERE name = 'contract.taskWeight'");
      await arm(gateway);
      const before = copyReads();
      await tick(gateway, 1);
      expect(fleet.calls.filter((c) => c.url === "/contracts/C-1/deliver")).toHaveLength(1);
      expect(copyReads()).toBe(before);
    }, 20_000);

    describe("meta#353: settled by hand before the purchase", () => {
      const purchases = () => agent.calls.filter((c) => c.url === "/ships/MINING-1/purchase");
      const fulfils = () => agent.calls.filter((c) => c.url === "/contracts/C-1/fulfill");

      it.each([
        ["seeded at CONTRACT_PURCHASE", "CONTRACT_PURCHASE", 1],
        ["reached by travel", "CONTRACT_TRAVEL_TO_MARKET", 2],
      ])("a contract fulfilled by hand (%s) buys nothing, ends the task and marks the row fulfilled", async (_name, phase, ticks) => {
        await seedRow(2, { required: 2, fulfilled: 2, fulfilledFlag: true });
        await seedTask(phase, 0);
        await pool.query("UPDATE ship_task SET waiting_until = '2025-12-31T00:00:00Z' WHERE ship_symbol = 'MINING-1' AND phase = 'CONTRACT_TRAVEL_TO_MARKET'");
        const gateway = app();
        await arm(gateway);
        await tick(gateway, ticks);
        expect((await contractRow()).status).toBe("fulfilled");
        expect((await taskRow()).contract_id).toBeNull();
        expect(purchases()).toHaveLength(0);
        expect((await eventsOf("contract_reconciled")).map((e) => e.detail.reason)).toEqual(["fulfilled in the game"]);
        expect(await eventsOf("mining_tick_error")).toHaveLength(0);
      }, 20_000);

      it("a contract fully hand-delivered buys nothing and moves the task to CONTRACT_FULFILL, which fulfils next tick", async () => {
        await seedRow(4, { required: 4, fulfilled: 4 });
        await seedTask("CONTRACT_PURCHASE", 0);
        const gateway = app();
        await arm(gateway);
        await tick(gateway, 1);
        expect(await taskRow()).toMatchObject({ phase: "CONTRACT_FULFILL", failure_count: 0 });
        expect(purchases()).toHaveLength(0);
        await tick(gateway, 1);
        expect(fulfils()).toHaveLength(1);
        expect(purchases()).toHaveLength(0);
      }, 20_000);

      it("a contract partly hand-delivered lowers the row first, then buys only what is still owed", async () => {
        await seedRow(10, { required: 10, fulfilled: 5 }); // the operator delivered 5; the task none
        await seedTask("CONTRACT_PURCHASE", 0);
        ship.cargo.capacity = 4;
        holdIron(2);
        const gateway = app();
        await arm(gateway);
        await tick(gateway, 1);
        expect(await contractRow()).toEqual({ status: "assigned", units_required: 5 });
        expect(purchases()).toHaveLength(0);
        await tick(gateway, 1);
        expect(purchases().map((c) => (JSON.parse(c.body) as StubBody).units)).toEqual([2]); // min(5 - 2 held, 4 - 2 room)
      }, 20_000);

      it("reads the copy on the purchase tick only, not on the dock tick (the refuel tick is pinned in taskFsm.test.ts)", async () => {
        await seedRow(2, { required: 2, fulfilled: 0 });
        await seedTask("CONTRACT_PURCHASE", 0);
        ship.nav.status = "IN_ORBIT";
        const gateway = app();
        // Nor does the rule that asks for a contract read anything (meta#511).
        await pool.query("UPDATE knob SET value = 0 WHERE name = 'contract.taskWeight'");
        await arm(gateway);
        const before = copyReads();
        await tick(gateway, 1);
        expect(fleet.calls.filter((c) => c.url === "/ships/MINING-1/dock")).toHaveLength(1);
        expect(copyReads() - before).toBe(0);
        expect(purchases()).toHaveLength(0);
        await tick(gateway, 1); // purchase
        expect(copyReads() - before).toBe(1);
        expect(purchases()).toHaveLength(1);
      }, 20_000);

      it("buys as today when the copy answers 503 at the purchase tick, and counts no failure", async () => {
        await seedRow(2, { required: 2, fulfilled: 2, fulfilledFlag: true });
        await seedTask("CONTRACT_PURCHASE", 0);
        const gateway = app();
        await arm(gateway);
        const original = agent.server.listeners("request")[0] as (req: http.IncomingMessage, res: http.ServerResponse) => void;
        agent.server.removeAllListeners("request");
        agent.server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
          if (req.url === "/copy/contracts" && req.method === "GET") {
            req.resume();
            respondJson(res, 503, { error: "not filled" });
            return;
          }
          original(req, res);
        });
        await tick(gateway, 1);
        expect(purchases()).toHaveLength(1);
        expect((await taskRow()).failure_count).toBe(0);
        expect(await eventsOf("mining_tick_error")).toHaveLength(0);
      }, 20_000);

      it("counts a failure, and buys nothing, when the row moved on before the outcome could be applied", async () => {
        await seedRow(2, { required: 2, fulfilled: 2, fulfilledFlag: true });
        await seedTask("CONTRACT_PURCHASE", 0);
        await pool.query("UPDATE contract SET status = 'fulfilled' WHERE contract_id = 'C-1'");
        const gateway = app();
        await arm(gateway);
        await tick(gateway, 1);
        expect(purchases()).toHaveLength(0);
        expect((await taskRow()).failure_count).toBe(1);
        expect(await eventsOf("mining_tick_error")).toHaveLength(1);
      }, 20_000);
    });
  });
});

/** What one idle tick with nothing new to discover requests, pinned on main before meta#279: the refresh adds none. */
const EXPECTED_IDLE_TICK_REQUESTS = ["agent GET /copy/agent", "agent GET /copy/contracts", "agent GET /copy/contracts", "agent GET /copy/contracts", "agent GET /copy/ships", "nav GET /systems", "nav GET /systems/X1-TEST/markets", "nav GET /systems/X1-TEST/waypoints"]; // meta#198: the store-only known-systems read; meta#480: one stored market read per system, no token
