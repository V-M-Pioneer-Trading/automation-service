import { forceFleetTick } from "../testSupport/appHooks";
import http from "http";
import type { AddressInfo } from "net";
import request from "supertest";
import type { Pool } from "pg";
import { FakeClock } from "../testSupport/fakeClock";
import { createTestApp } from "../testSupport/createTestApp";
import { bearer } from "../testSupport/authTokens";
import { createPool, migrate } from "../db";
import { resetDatabase } from "../testSupport/resetDatabase";
import { databaseUrl } from "../testSupport/databaseUrl";
import { copyShipBody, isCopyShipRead } from "../testSupport/copyShips";

interface ShipTask {
  phase: string;
  waitingUntil: string | null;
  marketWaypoint: string | null;
  tradeSymbol: string | null;
  cycleRevenue: number;
  cycleStartedAt: string | null;
}
interface ShipBody {
  task: ShipTask;
}
interface EventsBody {
  events: { type: string }[];
}
interface ObservationRow {
  asteroid_waypoint: string;
  revenue: string | number;
  units_extracted: string | number;
  travel_distance: string | number;
  cycle_hours: string | number;
}
interface FlightRow {
  distance: string | number;
  hours: string | number;
}

/** Minimal mutable SpaceTraders-shaped ship the agent-service stub serves. */
function makeShip(overrides: Record<string, unknown> = {}) {
  return {
    symbol: "MINING-1",
    nav: {
      systemSymbol: "X1-TEST",
      waypointSymbol: "X1-TEST-MARKET",
      status: "DOCKED",
      // Same shape a real nav route has — the endpoint coordinates and
      // departure time are what make a flight measurable.
      route: { arrival: "2026-01-01T00:00:00Z" } as {
        arrival: string;
        departureTime?: string;
        origin?: { symbol: string; x: number; y: number };
        destination?: { symbol: string; x: number; y: number };
      },
    },
    cooldown: { expiration: null },
    fuel: { current: 60, capacity: 100 },
    cargo: { units: 0, capacity: 1, inventory: [] as { symbol: string; units: number }[] },
    ...overrides,
  };
}

/** Starts a stub for one of the three existing services; test mutates `state` to drive responses. */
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

/** The one place waypoint coordinates are defined, shared by the nav and fleet stubs. */
const WAYPOINT_COORDS: Record<string, { x: number; y: number }> = {
  "X1-TEST-MARKET": { x: 0, y: 0 },
  "X1-TEST-BELT": { x: 10, y: 0 },
  "X1-TEST-MARKET-2": { x: 20, y: 0 },
};
const coordsOf = (symbol: string) => WAYPOINT_COORDS[symbol] ?? { x: 0, y: 0 };

describe("automation-service mining loop", () => {
  let pool: Pool;
  let clock: FakeClock;
  let ship: ReturnType<typeof makeShip>;

  let agent: ReturnType<typeof startStubServer>;
  let fleet: ReturnType<typeof startStubServer>;
  let nav: ReturnType<typeof startStubServer>;
  let agentUrl: string, fleetUrl: string, navUrl: string;
  let agentResponseDelayMs = 0;
  let orbitResponseDelayMs = 0;
  let onOrbit: (() => void) | null = null;
  // meta#36: when true, extract yields IRON_ORE then COPPER_ORE (two distinct
  // goods before cargo fills) and a second, COPPER_ORE-only market exists —
  // exercises the multi-good sell path without disturbing the other tests'
  // single-good fixtures.
  let multiGoodMode = false;

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    // Scouting off: this file drives the mining FSM end to end, and a scout
    // assignment winning a tick would take the ship away from that.
    await resetDatabase(pool);
    clock = new FakeClock(new Date("2026-01-01T00:00:00Z"));
    ship = makeShip();
    agentResponseDelayMs = 0;
    orbitResponseDelayMs = 0;
    onOrbit = null;
    multiGoodMode = false;

    agent = startStubServer((req, body, res) => {
      if (req.url === "/copy/agent" && req.method === "GET") {
        respondJson(res, 200, { credits: 100_000 });
        return;
      }
      if (isCopyShipRead(req.method, req.url, "MINING-1")) {
        // Real SpaceTraders auto-flips IN_TRANSIT -> IN_ORBIT once the arrival
        // time passes, with no client action required. Mirror that here against
        // the same fake clock the test controls, instead of leaving nav.status
        // stuck at IN_TRANSIT forever (which would make later phases misread a
        // long-finished transit as still in flight).
        if (ship.nav.status === "IN_TRANSIT" && clock.now() >= new Date(ship.nav.route.arrival)) {
          ship.nav.status = "IN_ORBIT";
        }
        const respond = () => { respondJson(res, 200, copyShipBody(req.url, ship)); };
        if (agentResponseDelayMs > 0) setTimeout(respond, agentResponseDelayMs);
        else respond();
        return;
      }
      if (req.url === "/copy/contracts" && req.method === "GET") {
        respondJson(res, 200, []); // no contracts in this suite — mining-only fixtures
        return;
      }
      if (req.url === "/ships/MINING-1/sell" && req.method === "POST") {
        if (multiGoodMode) {
          const parsed = JSON.parse(body) as { symbol: string; units: number };
          // Each market here only buys the one good it's stocked with — a
          // sell request for the wrong good is a bug, not something to paper
          // over, so this rejects instead of silently accepting it.
          const marketGoods: Record<string, string> = { "X1-TEST-MARKET": "IRON_ORE", "X1-TEST-MARKET-2": "COPPER_ORE" };
          const allowed = marketGoods[ship.nav.waypointSymbol];
          if (parsed.symbol !== allowed) {
            respondJson(res, 400, { error: `market ${ship.nav.waypointSymbol} does not buy ${parsed.symbol}` });
            return;
          }
          const item = ship.cargo.inventory.find((i) => i.symbol === parsed.symbol);
          if (item !== undefined) {
            item.units -= parsed.units;
            ship.cargo.units -= parsed.units;
            ship.cargo.inventory = ship.cargo.inventory.filter((i) => i.units > 0);
          }
          respondJson(res, 200, { data: { agent: {}, transaction: { totalPrice: parsed.units * 50 } } });
        } else {
          ship.cargo = { units: 0, capacity: 1, inventory: [] };
          respondJson(res, 200, { data: { agent: {}, transaction: { totalPrice: 50 } } });
        }
        return;
      }
      respondJson(res, 404, { error: "not found" });
    });

    fleet = startStubServer((req, body, res) => {
      if (req.url === "/ships/MINING-1/orbit") {
        ship.nav.status = "IN_ORBIT";
        onOrbit?.();
        const respond = () => { respondJson(res, 200, { data: { nav: ship.nav } }); };
        if (orbitResponseDelayMs > 0) setTimeout(respond, orbitResponseDelayMs);
        else respond();
      } else if (req.url === "/ships/MINING-1/dock") {
        ship.nav.status = "DOCKED";
        respondJson(res, 200, { data: { nav: ship.nav } });
      } else if (req.url === "/ships/MINING-1/navigate") {
        const parsed = JSON.parse(body) as { waypointSymbol: string };
        const origin = ship.nav.waypointSymbol;
        ship.nav.status = "IN_TRANSIT";
        ship.nav.waypointSymbol = parsed.waypointSymbol;
        const departureTime = clock.now().toISOString();
        const arrival = new Date(clock.now().getTime() + 1000).toISOString();
        // A real SpaceTraders nav route carries both endpoints' coordinates and
        // both timestamps. Mirrored here because that's what lets the fleet
        // measure its own speed instead of assuming one (see observations.ts).
        ship.nav.route = {
          arrival,
          departureTime,
          origin: { symbol: origin, ...coordsOf(origin) },
          destination: { symbol: parsed.waypointSymbol, ...coordsOf(parsed.waypointSymbol) },
        };
        respondJson(res, 200, { data: { nav: ship.nav } });
      } else if (req.url === "/ships/MINING-1/survey") {
        const expiration = new Date(clock.now().getTime() + 500).toISOString();
        respondJson(res, 200, {
          data: {
            surveys: [
              { signature: "SIG-1", symbol: "X1-TEST-BELT", deposits: [{ symbol: "IRON_ORE" }], expiration: new Date(clock.now().getTime() + 60_000).toISOString(), size: "MODERATE" },
            ],
            cooldown: { expiration },
          },
        });
      } else if (req.url === "/ships/MINING-1/extract/survey") {
        const expiration = new Date(clock.now().getTime() + 500).toISOString();
        if (multiGoodMode) {
          // First extract yields IRON_ORE, second (once cargo already holds
          // one good) yields a different good entirely — same survey, same
          // cooldown cycle, just like a real multi-deposit survey would.
          const symbol = ship.cargo.inventory.length === 0 ? "IRON_ORE" : "COPPER_ORE";
          const existing = ship.cargo.inventory.find((i) => i.symbol === symbol);
          if (existing !== undefined) existing.units += 1;
          else ship.cargo.inventory.push({ symbol, units: 1 });
          ship.cargo.units += 1;
          respondJson(res, 200, { data: { extraction: { yield: { symbol, units: 1 } }, cooldown: { expiration } } });
        } else {
          ship.cargo = { units: 1, capacity: 1, inventory: [{ symbol: "IRON_ORE", units: 1 }] };
          respondJson(res, 200, {
            data: { extraction: { yield: { symbol: "IRON_ORE", units: 1 } }, cooldown: { expiration } },
          });
        }
      } else if (req.url === "/ships/MINING-1/refuel") {
        ship.fuel.current = ship.fuel.capacity;
        respondJson(res, 200, { data: { agent: {} } });
      } else {
        respondJson(res, 404, { error: "unhandled: " + String(req.url) });
      }
    });

    nav = startStubServer((req, _body, res) => {
      if (req.url === "/systems") { respondJson(res, 200, { data: [{ symbol: "X1-TEST", charted: true }], total: 1 }); return; } // meta#198: the planner plans only in a charted system
      if (req.url === "/systems/X1-TEST/waypoints") {
        const waypoints = [
          { symbol: "X1-TEST-MARKET", type: "PLANET", ...coordsOf("X1-TEST-MARKET"), traits: [{ symbol: "MARKETPLACE" }] },
          { symbol: "X1-TEST-BELT", type: "ASTEROID_FIELD", ...coordsOf("X1-TEST-BELT"), traits: [] },
        ];
        if (multiGoodMode) {
          waypoints.push({
            symbol: "X1-TEST-MARKET-2",
            type: "PLANET",
            ...coordsOf("X1-TEST-MARKET-2"),
            traits: [{ symbol: "MARKETPLACE" }],
          });
        }
        respondJson(res, 200, { data: waypoints });
      } else if (req.url === "/systems/X1-TEST/markets") {
        respondJson(res, 200, {
          markets: [
            { symbol: "X1-TEST-MARKET", exchange: [{ symbol: "FUEL" }], tradeGoods: [{ symbol: "IRON_ORE", sellPrice: 50 }] },
            { symbol: "X1-TEST-MARKET-2", tradeGoods: [{ symbol: "COPPER_ORE", sellPrice: 40 }] },
          ],
        });
      } else if (req.url?.split("?")[0] === "/waypoints/X1-TEST-MARKET/market") {
        respondJson(res, 200, { symbol: "X1-TEST-MARKET", exchange: [{ symbol: "FUEL" }], tradeGoods: [{ symbol: "IRON_ORE", sellPrice: 50 }] });
      } else if (req.url?.split("?")[0] === "/waypoints/X1-TEST-MARKET-2/market") {
        respondJson(res, 200, { symbol: "X1-TEST-MARKET-2", tradeGoods: [{ symbol: "COPPER_ORE", sellPrice: 40 }] });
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
    // Every scheduler runs a real (unref'd) setInterval; stop each one explicitly
    // so it doesn't keep firing — and hitting the now-closed stub servers or the
    // ended pool — after the test that created it has finished.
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

  const waitForPhase = async (gateway: ReturnType<typeof createTestApp>, phase: string, maxTicks = 200) => {
    for (let tick = 0; tick <= maxTicks; tick++) {
      const res = await request(gateway).get("/api/automation/v1/autopilot/ships/MINING-1");
      if (res.status === 200 && (res.body as ShipBody).task.phase === phase) return (res.body as ShipBody).task;
      await forceFleetTick(gateway);
    }
    throw new Error(`timed out waiting for phase ${phase}`);
  };

  const waitForWaiting = async (gateway: ReturnType<typeof createTestApp>, maxTicks = 200) => {
    for (let tick = 0; tick <= maxTicks; tick++) {
      const res = await request(gateway).get("/api/automation/v1/autopilot/ships/MINING-1");
      if (res.status === 200 && (res.body as ShipBody).task.waitingUntil !== null) return (res.body as ShipBody).task;
      await forceFleetTick(gateway);
    }
    throw new Error("timed out waiting for a wait to be set");
  };

  // Distinct from waitForWaiting: guards against reobserving a wait that was
  // already pending (and about to resolve) when called a second time within
  // the same phase, e.g. across consecutive EXTRACT cooldowns — waitForWaiting
  // alone would just return instantly on the still-present prior value.
  const waitForNewWait = async (
    gateway: ReturnType<typeof createTestApp>,
    previousWaitingUntil: string | null,
    maxTicks = 200
  ) => {
    for (let tick = 0; tick <= maxTicks; tick++) {
      const res = await request(gateway).get("/api/automation/v1/autopilot/ships/MINING-1");
      if (res.status === 200 && (res.body as ShipBody).task.waitingUntil !== null && (res.body as ShipBody).task.waitingUntil !== previousWaitingUntil) {
        return (res.body as ShipBody).task;
      }
      await forceFleetTick(gateway);
    }
    throw new Error("timed out waiting for a new wait to be set");
  };

  it("runs a full mining cycle: travel, survey, extract, sell, refuel, and loops back", async () => {
    const gateway = app();
    await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});

    // TRAVEL_TO_ASTEROID: ship starts DOCKED elsewhere -> orbit, then navigate.
    await waitForPhase(gateway, "TRAVEL_TO_ASTEROID");
    await waitForWaiting(gateway); // navigate dispatched, waitingUntil set to +1000ms
    clock.advance(1000);
    await waitForPhase(gateway, "SURVEY");

    // SURVEY: dispatches survey, waits out its cooldown.
    await waitForWaiting(gateway);
    clock.advance(500);
    await waitForPhase(gateway, "EXTRACT");

    // EXTRACT: cargo capacity is 1, so a single extract fills it.
    await waitForWaiting(gateway);
    clock.advance(500);
    await waitForPhase(gateway, "TRAVEL_TO_MARKET");

    // TRAVEL_TO_MARKET: resolves best market via navigation-service, then navigates to it.
    await waitForWaiting(gateway);
    clock.advance(1000);
    await waitForPhase(gateway, "SELL");

    // SELL: dock -> sell -> refuel -> cycle completes back to TRAVEL_TO_ASTEROID.
    await waitForPhase(gateway, "TRAVEL_TO_ASTEROID");

    const eventsRes = await request(gateway).get("/api/automation/v1/autopilot/events?limit=50");
    const eventTypes = (eventsRes.body as EventsBody).events.map((e) => e.type).reverse();
    expect(eventTypes).toEqual(
      expect.arrayContaining([
        "mining_orbit",
        "mining_navigate",
        "mining_wait_resolved",
        "mining_survey",
        "mining_extract",
        "mining_cargo_full",
        "mining_market_selected",
        "mining_dock",
        "mining_sell",
        "mining_refuel",
        "mining_cycle_complete",
      ])
    );

    const finalTask = await request(gateway).get("/api/automation/v1/autopilot/ships/MINING-1").then((r) => (r.body as ShipBody).task);
    expect(finalTask.marketWaypoint).toBeNull();
    expect(finalTask.tradeSymbol).toBeNull();
    expect(ship.fuel.current).toBe(ship.fuel.capacity);

    // The cycle's tallies were reset for the next one, not left to accumulate.
    expect(finalTask.cycleRevenue).toBe(0);
    expect(finalTask.cycleStartedAt).toBeNull();

    // Closing the loop: what the cycle actually earned is now on record against
    // the field it was earned at, so the next planner decision scores this
    // field on evidence rather than on the cold-start prior.
    const { rows: observations } = await pool.query<ObservationRow>(
      "SELECT asteroid_waypoint, revenue, units_extracted, travel_distance, cycle_hours FROM mining_observation"
    );
    expect(observations).toHaveLength(1);
    expect(observations[0].asteroid_waypoint).toBe("X1-TEST-BELT");
    expect(Number(observations[0].revenue)).toBe(50); // the one sell in this cycle
    expect(Number(observations[0].units_extracted)).toBe(1);
    // Market (x=0) out to the belt (x=10) and back again.
    expect(Number(observations[0].travel_distance)).toBeCloseTo(20);
    expect(Number(observations[0].cycle_hours)).toBeGreaterThan(0);

    // And both legs were timed, which is what calibrates ship speed.
    const { rows: flights } = await pool.query<FlightRow>(
      "SELECT distance, hours FROM travel_observation WHERE hours IS NOT NULL"
    );
    expect(flights).toHaveLength(2);
    for (const flight of flights) {
      expect(Number(flight.distance)).toBeCloseTo(10);
      expect(Number(flight.hours)).toBeCloseTo(1000 / 3_600_000);
    }
    expect(ship.cargo.units).toBe(0);
  }, 20_000);

  it("lets the current wait finish on pause, then idles without dispatching the next action", async () => {
    const gateway = app();
    await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});

    await waitForWaiting(gateway); // mid navigate-to-asteroid
    await request(gateway).post("/api/automation/v1/autopilot/pause").set("Authorization", bearer());

    clock.advance(1000); // let the in-flight wait elapse
    await waitForPhase(gateway, "SURVEY"); // pause still lets this one wait resolve

    const callsAfterResolve = fleet.calls.length;
    // Ticks, not a sleep. Sleeping proved only that time passed; the assertion
    // below is that the loop *ran and chose not to dispatch*, which needs it to
    // have actually run.
    await tick(gateway, 5);
    expect(fleet.calls.length).toBe(callsAfterResolve); // no new action dispatched while paused and idle

    await request(gateway).post("/api/automation/v1/autopilot/abort").set("Authorization", bearer());
    const statusRes = await request(gateway).get("/api/automation/v1/autopilot/status");
    expect((statusRes.body as { status: string }).status).toBe("aborted");
  }, 10_000);

  it("resumes from the persisted phase after a restart instead of starting over", async () => {
    const firstRun = app();
    await request(firstRun).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});
    await waitForWaiting(firstRun); // navigate to asteroid dispatched
    clock.advance(1000);
    await waitForPhase(firstRun, "SURVEY");
    await request(firstRun).post("/api/automation/v1/autopilot/abort").set("Authorization", bearer()); // simulates disarm-on-restart

    const callsBeforeRestart = fleet.calls.length;

    const restarted = app(); // fresh app instance == fresh process, same DB
    await request(restarted).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});

    const task = await request(restarted).get("/api/automation/v1/autopilot/ships/MINING-1").then((r) => (r.body as ShipBody).task);
    expect(task.phase).toBe("SURVEY"); // resumed, not reset to TRAVEL_TO_ASTEROID

    await tick(restarted, 5);
    // Never re-dispatches orbit/navigate (already-completed steps) on resume.
    const dispatchedAgain = fleet.calls
      .slice(callsBeforeRestart)
      .some((c) => c.url === "/ships/MINING-1/orbit" || c.url === "/ships/MINING-1/navigate");
    expect(dispatchedAgain).toBe(false);
  }, 10_000);

  it("ticks again after an abort followed by a re-arm in the same process", async () => {
    const gateway = app();
    await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});
    await waitForWaiting(gateway); // navigate to the asteroid dispatched

    await request(gateway).post("/api/automation/v1/autopilot/abort").set("Authorization", bearer());
    await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});

    // Pre-fix, stop() left the scheduler's stopped flag set and start() never
    // cleared it, so a re-armed autopilot silently never ticked again.
    clock.advance(1000);
    await waitForPhase(gateway, "SURVEY");
  }, 10_000);

  it("discards a tick's result instead of persisting or logging it as a real action if abort lands mid-flight", async () => {
    // The dispatch itself can't be un-sent once the tick has awaited it — but
    // an abort that lands while that await is in flight must still stop the
    // result from being recorded as something the (now-aborted) autopilot did.
    // meta#198: the ship comes from the tick's fleet read, so the slow call is the dispatch itself (an abort landing
    // during the fleet read ends the walk before any ship is touched).
    orbitResponseDelayMs = 250;
    // Pre-seed an already-assigned target so tick 1 goes straight to dispatch
    // (orbit) rather than spending its one atomic action on planning first —
    // this test is specifically about discarding an in-flight dispatch.
    await pool.query(
      `INSERT INTO ship_task (ship_symbol, phase, asteroid_waypoint, updated_at) VALUES ($1, $2, $3, $4)`,
      ["MINING-1", "TRAVEL_TO_ASTEROID", "X1-TEST-BELT", clock.now()]
    );
    const gateway = app();

    await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});

    // Start a tick without awaiting it: it blocks on the slow orbit call, so
    // the abort below genuinely lands mid-flight. This used to be two sleeps
    // sized by guess — 30ms to hope the tick had started, 400ms to hope it had
    // finished. Holding the promise makes both exact.
    const orbitSent = new Promise<void>((resolve) => { onOrbit = resolve; });
    const inFlight = forceFleetTick(gateway);
    await orbitSent; // the abort lands while the orbit call is in flight
    await request(gateway).post("/api/automation/v1/autopilot/abort").set("Authorization", bearer());
    await inFlight;

    expect(fleet.calls.some((c) => c.url === "/ships/MINING-1/orbit")).toBe(true); // dispatch really happened

    const eventsRes = await request(gateway).get("/api/automation/v1/autopilot/events?limit=50");
    const eventTypes = (eventsRes.body as EventsBody).events.map((e) => e.type);
    expect(eventTypes).not.toContain("mining_orbit"); // never recorded as a real, autopilot-owned action
    expect(eventTypes).toContain("mining_discarded_after_abort");
  }, 10_000);

  it("meta#36: sells each cargo good at a market that buys it instead of erroring on a multi-good hold", async () => {
    multiGoodMode = true;
    ship = makeShip({ cargo: { units: 0, capacity: 2, inventory: [] } });

    const gateway = app();
    await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});

    await waitForPhase(gateway, "TRAVEL_TO_ASTEROID");
    await waitForWaiting(gateway);
    clock.advance(1000);
    await waitForPhase(gateway, "SURVEY");

    await waitForWaiting(gateway);
    clock.advance(500);
    await waitForPhase(gateway, "EXTRACT");

    // EXTRACT loops twice before cargo fills (capacity 2): dispatchExtract
    // checks cargo-full *before* extracting, so the extract that fills cargo
    // still runs (and waits out its own cooldown) before the next dispatch
    // sees it's full and moves on with no further wait. Track each wait's own
    // value (waitForNewWait, not waitForWaiting) — the second cooldown is
    // already pending by the time we look again, so a plain "is a wait set"
    // check would just reobserve the first one instead of catching the second.
    const firstExtractWait = await waitForWaiting(gateway); // first extract dispatched (-> IRON_ORE), cooldown wait
    clock.advance(500);
    await waitForNewWait(gateway, firstExtractWait.waitingUntil); // second extract dispatched (-> COPPER_ORE), cooldown wait
    clock.advance(500);
    await waitForPhase(gateway, "TRAVEL_TO_MARKET"); // cargo now full

    // First market stop: IRON_ORE's market. Pre-fix, market selection and
    // selling only ever looked at task.tradeSymbol (whichever good was
    // extracted *last* — COPPER_ORE here), so this market would never even
    // be chosen and the sell would error against whatever market was.
    await waitForWaiting(gateway);
    clock.advance(1000);
    await waitForPhase(gateway, "SELL");

    // Sells IRON_ORE, then discovers this market won't buy the remaining
    // COPPER_ORE and re-shops instead of erroring (mining_market_reselect).
    await waitForPhase(gateway, "TRAVEL_TO_MARKET");

    // Second market stop: COPPER_ORE's market — cargo empties, cycle completes.
    await waitForWaiting(gateway);
    clock.advance(1000);
    await waitForPhase(gateway, "SELL");
    await waitForPhase(gateway, "TRAVEL_TO_ASTEROID");

    const eventsRes = await request(gateway).get("/api/automation/v1/autopilot/events?limit=100");
    const eventTypes = (eventsRes.body as EventsBody).events.map((e) => e.type).reverse();
    expect(eventTypes).not.toContain("mining_tick_error"); // never the repeating error loop meta#36 describes
    expect(eventTypes).toContain("mining_market_reselect");
    expect(eventTypes.filter((t: string) => t === "mining_market_selected")).toHaveLength(2); // two distinct market stops

    const soldSymbols = agent.calls
      .filter((c) => c.url === "/ships/MINING-1/sell")
      .map((c) => (JSON.parse(c.body) as { symbol: string }).symbol)
      .sort();
    expect(soldSymbols).toEqual(["COPPER_ORE", "IRON_ORE"]); // both goods actually sold, not jettisoned

    expect(ship.cargo.units).toBe(0);
  }, 20_000);
});
