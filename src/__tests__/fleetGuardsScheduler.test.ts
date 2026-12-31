import { ConfirmedCycles } from "../confirmedCycles";
import type { Pool } from "pg";
import { AutopilotState } from "../autopilotState";
import { ContractRepo } from "../contractRepo";
import { createPool, migrate } from "../db";
import { EventLog } from "../eventLog";
import type { Contract, KnownSystem, ShipSnapshot, WaypointSummary } from "../gameClients";
import { KnobRepo } from "../knobs";
import { MarketIntelRepo } from "../marketIntelRepo";
import { ObservationRepo } from "../observations";
import { Planner } from "../planner";
import { FleetScheduler } from "../scheduler";
import { ShipTaskRepo } from "../shipTaskRepo";
import { FakeClock } from "../testSupport/fakeClock";
import { fakeGameClients, type FakeClients } from "../testSupport/fakeGameClients";
import { databaseUrl } from "../testSupport/databaseUrl";
import { resetDatabase } from "../testSupport/resetDatabase";

/**
 * meta#198: the scheduler-side guards a fleet of unlike ships needs, driven through `FleetScheduler.forceTick()` with
 * the real planner over fake game clients that record every call (an unstubbed one rejects): no planning in an
 * uncharted system (R3), no contract discovery for a ship that cannot work a contract (R4), and a fuel-free probe that
 * really leaves its waypoint and never refuels (R2).
 */

const NOW = new Date("2026-01-01T00:00:00Z");

const waypoint = (symbol: string, type: string, x: number, traits: string[] = []): WaypointSummary => ({
  symbol,
  type,
  x,
  y: 0,
  traits: traits.map((t) => ({ symbol: t })),
});

const probeAt = (systemSymbol: string, waypointSymbol: string): ShipSnapshot => ({
  symbol: "PROBE-1",
  nav: { systemSymbol, waypointSymbol, status: "DOCKED", route: { arrival: NOW.toISOString() } },
  cooldown: { expiration: null },
  fuel: { current: 0, capacity: 0 },
  cargo: { units: 0, capacity: 0, inventory: [] },
  mounts: [],
});

const profitableOffer = (): Contract => ({
  id: "C-NEW",
  factionSymbol: "COSMIC",
  type: "PROCUREMENT",
  terms: {
    deadline: "2027-01-01T00:00:00Z",
    payment: { onAccepted: 10_000, onFulfilled: 90_000 },
    deliver: [{ tradeSymbol: "IRON_ORE", destinationSymbol: "X1-MARKET", unitsRequired: 10, unitsFulfilled: 0 }],
  },
  accepted: false,
  fulfilled: false,
  expiration: "2027-01-01T00:00:00Z",
  deadlineToAccept: "2027-01-01T00:00:00Z",
});

describe("scheduler guards for a many-ship fleet (meta#198)", () => {
  let pool: Pool;
  let clock: FakeClock;
  let state: AutopilotState;
  let schedulers: FleetScheduler[];
  let calls: string[];
  let ship: ShipSnapshot;
  let systems: KnownSystem[];
  let offered: Contract[];

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDatabase(pool, { enableScouting: true });
    clock = new FakeClock(NOW);
    state = new AutopilotState();
    schedulers = [];
    calls = [];
    systems = [
      { symbol: "X1", charted: true },
      { symbol: "X2", charted: false },
    ];
    offered = [];
    ship = probeAt("X1", "X1-HOME");
  });
  afterEach(async () => {
    for (const s of schedulers) await s.stop(); // releases the dispatch lock's pooled connection
  });

  const recordingClients = (): FakeClients =>
    fakeGameClients({
      getShips: () => {
        calls.push("getShips");
        return Promise.resolve([structuredClone(ship)]);
      },
      getKnownSystems: () => {
        calls.push("getKnownSystems");
        return Promise.resolve(systems);
      },
      getSystemWaypoints: (system: string) => {
        calls.push(`getSystemWaypoints ${system}`);
        return Promise.resolve([waypoint("X1-HOME", "PLANET", 0), waypoint("X1-BELT", "ASTEROID_FIELD", 20), waypoint("X1-MARKET", "PLANET", 300, ["MARKETPLACE"])]);
      },
      getAgent: () => Promise.resolve({ credits: 1_000_000 }),
      getContracts: () => {
        calls.push("getContracts");
        return Promise.resolve(offered);
      },
      getStoredMarket: (symbol: string) => Promise.resolve({ symbol, exchange: [{ symbol: "FUEL" }], tradeGoods: [{ symbol: "IRON_ORE", sellPrice: 10, purchasePrice: 10 }] }),
      getStoredMarkets: () => Promise.resolve([{ symbol: "X1-MARKET", exchange: [{ symbol: "FUEL" }], tradeGoods: [{ symbol: "IRON_ORE", sellPrice: 10, purchasePrice: 10 }] }]),
      getFreshMarket: (symbol: string) => {
        calls.push(`getFreshMarket ${symbol}`);
        return Promise.resolve({ symbol, tradeGoods: [{ symbol: "IRON_ORE", sellPrice: 10, purchasePrice: 10 }] });
      },
      acceptContract: (id: string) => {
        calls.push(`acceptContract ${id}`);
        return Promise.reject(new Error("an accept must never be reached in these cases"));
      },
      orbit: () => {
        calls.push("orbit");
        ship = { ...ship, nav: { ...ship.nav, status: "IN_ORBIT" } };
        return Promise.resolve(undefined);
      },
      navigate: (_symbol: string, destination: string) => {
        calls.push(`navigate ${destination}`);
        const arrival = new Date(clock.now().getTime() + 60_000).toISOString();
        ship = { ...ship, nav: { ...ship.nav, waypointSymbol: destination, status: "IN_TRANSIT", route: { arrival } } };
        return Promise.resolve({ data: { nav: ship.nav } });
      },
      dock: () => {
        calls.push("dock");
        ship = { ...ship, nav: { ...ship.nav, status: "DOCKED" } };
        return Promise.resolve(undefined);
      },
      refuel: () => {
        calls.push("refuel");
        return Promise.resolve(undefined);
      },
    });

  const build = (replanIntervalMs = 300_000) => {
    const clients = recordingClients();
    const contracts = new ContractRepo(pool, clock);
    const knobs = new KnobRepo(pool);
    const marketIntel = new MarketIntelRepo(pool, clock);
    const observations = new ObservationRepo(pool, clock);
    const s = new FleetScheduler({ confirmed: new ConfirmedCycles(),
      state,
      tasks: new ShipTaskRepo(pool, clock),
      events: new EventLog(pool, clock),
      clients,
      clock,
      planner: new Planner(clients, knobs, observations, contracts, marketIntel, new ShipTaskRepo(pool, clock)),
      knobs,
      contracts,
      marketIntel,
      observations,
      pool,
      intervalMs: 100_000,
      replanIntervalMs,
    });
    schedulers.push(s);
    s.start();
    return s;
  };

  const eventsOf = async (type: string) => (await new EventLog(pool, clock).list(500)).filter((e) => e.type === type);
  const waypointReads = () => calls.filter((c) => c.startsWith("getSystemWaypoints"));

  describe("R3 uncharted system", () => {
    beforeEach(() => {
      ship = probeAt("X2", "X2-HOME");
    });

    it("live: over many ticks no waypoint read, no discovery, no assignment, and one event", async () => {
      offered = [profitableOffer()];
      state.arm("live");
      const s = build();
      for (let i = 0; i < 5; i++) await s.forceTick();
      expect(waypointReads()).toEqual([]);
      expect(calls).not.toContain("getContracts");
      expect((await new ShipTaskRepo(pool, clock).get(ship.symbol))?.taskKind).toBe("mining"); // the untouched default row
      expect(await eventsOf("planner_assignment")).toEqual([]);
      const reported = await eventsOf("planner_system_not_charted");
      expect(reported).toHaveLength(1);
      expect(reported[0].detail).toEqual({ shipSymbol: ship.symbol, systemSymbol: "X2" });
    });

    it("the replan skips it too, with the one known-systems read and no repeat event", async () => {
      state.arm("live");
      const s = build();
      await s.forceTick();
      s.requestReplan("test");
      await s.forceTick();
      expect(waypointReads()).toEqual([]);
      expect(await eventsOf("planner_system_not_charted")).toHaveLength(1);
      expect(await eventsOf("replan_executed")).toHaveLength(1);
    });

    it("shadow: no preview walks the system either", async () => {
      state.arm("shadow");
      const s = build();
      for (let i = 0; i < 3; i++) await s.forceTick();
      expect(waypointReads()).toEqual([]);
      expect(await eventsOf("planner_shadow_assignment")).toEqual([]);
      expect(await eventsOf("planner_system_not_charted")).toHaveLength(1);
    });

    it("once the system is charted (opened on the map) the ship is planned, and a later spell reports again", async () => {
      state.arm("live");
      const s = build();
      await s.forceTick();
      systems = [{ symbol: "X1", charted: true }, { symbol: "X2", charted: true }];
      await s.forceTick();
      expect(waypointReads()).toEqual(["getSystemWaypoints X2"]);
      expect(await eventsOf("planner_system_not_charted")).toHaveLength(1);
    });
  });

  describe("R4 discovery taker and R2 the probe at work", () => {
    it("an idle probe, the only idle ship, never runs discovery: the offer is neither evaluated nor declined", async () => {
      offered = [profitableOffer()];
      state.arm("live");
      const s = build();
      await s.forceTick();
      expect(calls).not.toContain("getContracts");
      expect(calls.filter((c) => c.startsWith("acceptContract"))).toEqual([]);
      expect(await eventsOf("contract_evaluated")).toEqual([]);
      expect(await new ContractRepo(pool, clock).knownIds()).toEqual(new Set());
      // The replan path holds the same rule.
      s.requestReplan("test");
      await s.forceTick();
      expect(calls).not.toContain("getContracts");
      expect(await new ContractRepo(pool, clock).knownIds()).toEqual(new Set());
    });

    it("the probe gets a scout target beyond its own waypoint, leaves it, and never refuels", async () => {
      state.arm("live");
      const s = build();
      await s.forceTick(); // assign
      const task = await new ShipTaskRepo(pool, clock).get(ship.symbol);
      expect(task).toMatchObject({ taskKind: "scout", asteroidWaypoint: "X1-MARKET" });
      await s.forceTick(); // orbit
      await s.forceTick(); // navigate: 300 units with no tank at all
      expect(calls).toContain("navigate X1-MARKET");
      clock.advance(120_000);
      for (let i = 0; i < 4; i++) await s.forceTick(); // arrive, dock, refresh
      expect(calls).toContain("getFreshMarket X1-MARKET");
      expect(calls).not.toContain("refuel");
      expect(await eventsOf("mining_tick_error")).toEqual([]);
    });
  });
});
