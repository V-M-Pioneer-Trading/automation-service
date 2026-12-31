import { ConfirmedCycles } from "../confirmedCycles";
import type { Pool } from "pg";
import { AutopilotState } from "../autopilotState";
import { configFromEnv } from "../config";
import { ContractRepo, type ContractRecord } from "../contractRepo";
import { createPool, migrate } from "../db";
import { EventLog } from "../eventLog";
import { REPEATED_DENIED_EVENT } from "../fleetEvents";
import { UpstreamCallError, type Contract, type ShipSnapshot, type WaypointSummary } from "../gameClients";
import { KnobRepo } from "../knobs";
import { MarketIntelRepo } from "../marketIntelRepo";
import { ObservationRepo } from "../observations";
import { pauseStateOf } from "../pauseState";
import { Planner } from "../planner";
import { AUTOPILOT_ACTOR } from "../autopilotLifecycle";
import { FleetScheduler, REPEATED_DENIED_THRESHOLD } from "../scheduler";
import { ShipTaskRepo, type ShipTask } from "../shipTaskRepo";
import { FakeClock } from "../testSupport/fakeClock";
import { fakeGameClients, type FakeClients } from "../testSupport/fakeGameClients";
import { databaseUrl } from "../testSupport/databaseUrl";
import { liveContracts } from "../testSupport/liveContracts";
import { resetDatabase } from "../testSupport/resetDatabase";

/**
 * meta#198: the autopilot drives every ship of agent-service's stored copy. Driven through `FleetScheduler.forceTick()`
 * and `settled()` with the real planner over fake game clients that record every call (an unstubbed one rejects).
 * The fleet is whatever `getShips` answers at the tick's start; actions mutate that ship in `fleet`.
 */

const NOW = new Date("2026-01-01T00:00:00Z");
const LATER = new Date(NOW.getTime() + 3_600_000);

const waypoint = (symbol: string, type: string, x: number, traits: string[] = []): WaypointSummary => ({
  symbol,
  type,
  x,
  y: 0,
  traits: traits.map((t) => ({ symbol: t })),
});
const WAYPOINTS = [waypoint("X1-HOME", "PLANET", 0), waypoint("X1-BELT", "ASTEROID_FIELD", 20), waypoint("X1-MARKET", "PLANET", 10, ["MARKETPLACE"])];

const miner = (symbol: string, at = "X1-HOME"): ShipSnapshot => ({
  symbol,
  nav: { systemSymbol: "X1", waypointSymbol: at, status: "DOCKED", route: { arrival: NOW.toISOString() } },
  cooldown: { expiration: null },
  fuel: { current: 400, capacity: 400 },
  cargo: { units: 0, capacity: 40, inventory: [] },
  mounts: [{ symbol: "MOUNT_MINING_LASER_I" }, { symbol: "MOUNT_SURVEYOR_I" }],
});
/** A real SpaceTraders probe: no tank, no mounts, no hold. */
const probe = (symbol: string): ShipSnapshot => ({
  ...miner(symbol),
  fuel: { current: 0, capacity: 0 },
  cargo: { units: 0, capacity: 0, inventory: [] },
  mounts: [],
});

const contract = (contractId: string, overrides: Partial<ContractRecord> = {}): ContractRecord => ({
  contractId,
  tradeSymbol: "IRON_ORE",
  destinationWaypoint: "X1-MARKET",
  unitsRequired: 10,
  totalPayment: 100_000,
  status: "accepted",
  expectedProfit: 60_000, // floor estimate 40,000
  cycleHours: 1,
  travelDistance: 0,
  procurementMarket: "X1-MARKET",
  operatorAccepted: false,
  ...overrides,
});

const denied = (symbol: string) =>
  new UpstreamCallError(`POST /ships/${symbol}/orbit: 403 Agent does not own ship ${symbol}.`, "denied", `POST /ships/${symbol}/orbit: 403`, { status: 403 });

describe("the autopilot drives every ship of the stored copy (meta#198)", () => {
  let pool: Pool;
  let clock: FakeClock;
  let state: AutopilotState;
  let tasks: ShipTaskRepo;
  let schedulers: FleetScheduler[];
  let calls: string[];
  let fleet: Map<string, ShipSnapshot>;
  let credits: number;
  let offered: Contract[];
  /** A call (`"orbit A-1"`) held until the test releases it; `onHeld` runs once it is reached. */
  let hold: { call: string; reached: () => void; release: Promise<void> } | null;
  let failing: Map<string, () => Error>;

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
    tasks = new ShipTaskRepo(pool, clock);
    schedulers = [];
    calls = [];
    fleet = new Map();
    credits = 1_000_000;
    offered = [];
    hold = null;
    failing = new Map();
  });
  afterEach(async () => {
    for (const s of schedulers) await s.stop();
  });

  const put = (...ships: ShipSnapshot[]) => {
    for (const s of ships) fleet.set(s.symbol, s);
  };
  const update = (symbol: string, change: (s: ShipSnapshot) => ShipSnapshot) => {
    const s = fleet.get(symbol);
    if (s !== undefined) fleet.set(symbol, change(s));
  };

  /** Records an action call, honours a hold or a failure set for it, then applies `effect`. */
  const act = async <T>(call: string, effect: () => T): Promise<T> => {
    calls.push(call);
    const fail = failing.get(call);
    if (fail !== undefined) throw fail();
    if (hold?.call === call) {
      hold.reached();
      await hold.release;
    }
    return effect();
  };

  const clients = (): FakeClients =>
    fakeGameClients({
      getShips: () => {
        calls.push("getShips");
        return Promise.resolve([...fleet.values()].map((s) => structuredClone(s)));
      },
      getShip: (symbol: string) => {
        calls.push(`getShip ${symbol}`);
        return Promise.reject(new Error("the fleet tick never reads one ship"));
      },
      getKnownSystems: () => {
        calls.push("getKnownSystems");
        return Promise.resolve([{ symbol: "X1", charted: true }]);
      },
      getSystemWaypoints: (system: string) => {
        calls.push(`getSystemWaypoints ${system}`);
        const fail = failing.get("getSystemWaypoints");
        if (fail !== undefined) return Promise.reject(fail());
        return Promise.resolve(WAYPOINTS);
      },
      getAgent: () => {
        calls.push("getAgent");
        return Promise.resolve({ credits });
      },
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
      orbit: (symbol: string) => act(`orbit ${symbol}`, () => { update(symbol, (s) => ({ ...s, nav: { ...s.nav, status: "IN_ORBIT" } })); }),
      dock: (symbol: string) => act(`dock ${symbol}`, () => { update(symbol, (s) => ({ ...s, nav: { ...s.nav, status: "DOCKED" } })); }),
      navigate: (symbol: string, destination: string) =>
        act(`navigate ${symbol}`, () => {
          const arrival = new Date(clock.now().getTime() + 60_000).toISOString();
          const before = fleet.get(symbol);
          if (before === undefined) throw new Error(`no ship ${symbol}`);
          const nav = { ...before.nav, waypointSymbol: destination, status: "IN_TRANSIT" as const, route: { arrival } };
          fleet.set(symbol, { ...before, nav });
          return { data: { nav } };
        }),
      refuel: (symbol: string) => act(`refuel ${symbol}`, () => undefined),
      deliverContract: (contractId: string, symbol: string, tradeSymbol: string, units: number) =>
        act(`deliver ${symbol}`, () => {
          update(symbol, (s) => ({
            ...s,
            cargo: { ...s.cargo, units: s.cargo.units - units, inventory: s.cargo.inventory.map((i) => (i.symbol === tradeSymbol ? { ...i, units: i.units - units } : i)) },
          }));
          return { data: { contract: { id: contractId } as Contract } };
        }),
      purchase: (symbol: string, tradeSymbol: string, units: number) =>
        act(`purchase ${symbol}`, () => {
          update(symbol, (s) => ({ ...s, cargo: { ...s.cargo, units: s.cargo.units + units, inventory: [...s.cargo.inventory, { symbol: tradeSymbol, units }] } }));
          return { data: { transaction: { totalPrice: units * 10 } } };
        }),
    });

  const build = (replanIntervalMs = 300_000) => {
    const c = clients();
    const contracts = new ContractRepo(pool, clock);
    const knobs = new KnobRepo(pool);
    const marketIntel = new MarketIntelRepo(pool, clock);
    const observations = new ObservationRepo(pool, clock);
    const s = new FleetScheduler({ confirmed: new ConfirmedCycles(),
      state,
      tasks,
      events: new EventLog(pool, clock),
      clients: c,
      clock,
      planner: new Planner(c, knobs, observations, contracts, marketIntel, new ShipTaskRepo(pool, clock)),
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

  const eventsOf = async (type: string) => (await new EventLog(pool, clock).list(1000)).filter((e) => e.type === type);
  /** A contract or scout decision nests its scoring block, ship included, under `miningDetail` (plannerDecision.ts). */
  const shipOf = (detail: Record<string, unknown>): unknown => detail.shipSymbol ?? (detail.miningDetail as Record<string, unknown> | undefined)?.shipSymbol;
  const decisionsFor = async (symbol: string) => (await eventsOf("planner_assignment")).filter((e) => shipOf(e.detail) === symbol);
  /** A mining task one orbit away from its first navigate: its next step is one `orbit` call. */
  const working = async (symbol: string, fields: Partial<ShipTask> = {}) => {
    const row = await tasks.getOrCreate(symbol);
    await tasks.save({ ...row, taskKind: "mining", phase: "TRAVEL_TO_ASTEROID", asteroidWaypoint: "X1-BELT", ...fields });
  };
  const holdCall = (call: string) => {
    let reached!: () => void;
    let release!: () => void;
    const atCall = new Promise<void>((r) => { reached = r; });
    hold = { call, reached, release: new Promise<void>((r) => { release = r; }) };
    return { atCall, release: () => { release(); } };
  };
  const actionsOf = (symbol: string) => calls.filter((c) => c.endsWith(` ${symbol}`) && !c.startsWith("getShip"));

  describe("criterion 1: every ship of the copy", () => {
    it("a miner and a probe both get a planner decision, then both advance; no ship is read alone", async () => {
      put(miner("A-MINER"), probe("B-PROBE"));
      // One market, so one scout (meta#458): the miner mines and leaves it to the probe.
      await tasks.getOrCreate("A-MINER");
      await pool.query("UPDATE ship_task SET pinned_kind = 'mining' WHERE ship_symbol = 'A-MINER'");
      state.arm("live");
      const s = build();
      await s.forceTick();
      expect(await decisionsFor("A-MINER")).toHaveLength(1);
      expect(await decisionsFor("B-PROBE")).toHaveLength(1);
      const a = await tasks.get("A-MINER");
      const b = await tasks.get("B-PROBE");
      expect(a?.asteroidWaypoint).not.toBeNull();
      expect(b).toMatchObject({ taskKind: "scout" }); // the probe can only scout
      calls.length = 0;
      await s.forceTick();
      expect(actionsOf("A-MINER").length).toBeGreaterThan(0);
      expect(actionsOf("B-PROBE").length).toBeGreaterThan(0);
      expect(calls.filter((c) => c.startsWith("getShip "))).toEqual([]);
    });

    it("the app's config no longer needs MINING_SHIP_SYMBOL", () => {
      const keep = { ...process.env };
      try {
        Object.assign(process.env, {
          DATABASE_URL: "postgres://x",
          NAVIGATION_SERVICE_URL: "http://nav",
          AGENT_SERVICE_URL: "http://agent",
          FLEET_SERVICE_URL: "http://fleet",
          AUTH_M2M_TOKEN_URL: "http://auth/token",
          AUTH_M2M_CALLER_SECRET: "test-only",
          AUTH_INTROSPECTION_URL: "http://auth/introspect",
          AUTH_INTROSPECTION_SECRET: "test-only",
        });
        delete process.env.MINING_SHIP_SYMBOL;
        expect(() => configFromEnv()).not.toThrow();
        expect(configFromEnv()).not.toHaveProperty("miningShipSymbol");
      } finally {
        process.env = keep;
      }
    });
  });

  describe("criterion 2: membership follows the copy", () => {
    it("a ship added to the copy between two ticks gets a decision on the next tick, no restart", async () => {
      put(miner("A-1"));
      state.arm("live");
      const s = build();
      await s.forceTick();
      put(miner("B-2"));
      await s.forceTick();
      expect(await decisionsFor("B-2")).toHaveLength(1);
    });
  });

  describe("criterion 3: manual, pin and pause per ship", () => {
    it("manual and a pin hold for a ship that is not first in walk order", async () => {
      put(miner("A-1"), miner("B-2"), miner("C-3"));
      await tasks.getOrCreate("B-2");
      await tasks.takeManualControl("B-2");
      await tasks.getOrCreate("C-3");
      await tasks.setPin("C-3", "contract"); // nothing to work: none, never mining
      state.arm("live");
      const s = build();
      await s.forceTick();
      expect(await decisionsFor("B-2")).toEqual([]);
      expect(actionsOf("B-2")).toEqual([]);
      expect((await tasks.get("C-3"))?.asteroidWaypoint).toBeNull();
      expect((await decisionsFor("C-3"))[0].detail).toMatchObject({ chosenKind: "none" });
      expect((await tasks.get("A-1"))?.asteroidWaypoint).not.toBeNull();
    });

    it("pause per ship: one with a recorded wait reads finishing and resolves it, another between steps reads waiting and starts nothing", async () => {
      put(miner("A-1", "X1-BELT"), miner("B-2"));
      update("A-1", (s) => ({ ...s, nav: { ...s.nav, status: "IN_ORBIT" } }));
      await working("A-1", { phase: "EXTRACT", waitingUntil: NOW });
      await working("B-2");
      state.arm("live");
      state.pause();
      const s = build();
      const [a, b] = [await tasks.get("A-1"), await tasks.get("B-2")];
      if (a === null || b === null) throw new Error("rows missing");
      expect(pauseStateOf(a, "paused", "live")).toBe("finishing");
      expect(pauseStateOf(b, "paused", "live")).toBe("waiting");
      await s.forceTick();
      expect(actionsOf("B-2")).toEqual([]);
      expect((await tasks.get("A-1"))?.waitingUntil).toBeNull(); // the wait was resolved
    });

    it("T2: a row of a ship absent from the last fleet read reads null; before any fleet read every row counts as driven", async () => {
      put(miner("A-1", "X1-BELT"));
      update("A-1", (s) => ({ ...s, nav: { ...s.nav, status: "IN_ORBIT" } }));
      const later = new Date(NOW.getTime() + 60_000); // not elapsed: the paused tick leaves both waits pending
      await working("A-1", { phase: "EXTRACT", waitingUntil: later });
      await working("GONE-9", { phase: "EXTRACT", waitingUntil: later }); // left over: not a ship of the copy
      state.arm("live");
      state.pause();
      const s = build();
      const row = async (symbol: string) => {
        const t = await tasks.get(symbol);
        if (t === null) throw new Error(`no row for ${symbol}`);
        return t;
      };
      expect(pauseStateOf(await row("GONE-9"), "paused", "live", s.lastFleet)).toBe("finishing"); // no fleet read yet
      await s.forceTick();
      expect(pauseStateOf(await row("GONE-9"), "paused", "live", s.lastFleet)).toBeNull();
      expect(pauseStateOf(await row("A-1"), "paused", "live", s.lastFleet)).toBe("finishing");
    });
  });

  describe("criterion 4: reads per tick", () => {
    it("N ships: one fleet read and no other ship read per tick; a ship with nothing to do makes no call; a working ship makes one action", async () => {
      put(miner("A-1"), miner("B-2"), miner("C-3"));
      await working("A-1");
      await tasks.getOrCreate("B-2");
      await tasks.setPin("B-2", "contract"); // the pool: no contract, no task
      await working("C-3", { waitingUntil: LATER }); // in flight: no step this tick
      state.arm("live");
      const s = build();
      await s.forceTick();
      calls.length = 0;
      await s.forceTick();
      expect(calls.filter((c) => c === "getShips")).toHaveLength(1);
      expect(calls.filter((c) => c.startsWith("getShip "))).toEqual([]);
      expect(actionsOf("B-2")).toEqual([]);
      expect(actionsOf("C-3")).toEqual([]);
      expect(actionsOf("A-1")).toHaveLength(1);
    });
  });

  describe("criterion 6: claims across ships", () => {
    beforeEach(async () => {
      await pool.query("UPDATE knob SET value = 20000 WHERE name = 'credit.reserveFloor'");
      await pool.query("UPDATE knob SET value = 0 WHERE name IN ('mine.taskWeight', 'scout.creditsPerRefresh')");
    });

    it("two idle ships, two accepted contracts, credits that cover one with the reservation: one claim, the other ship gets no contract", async () => {
      const contracts = new ContractRepo(pool, clock);
      await contracts.record(contract("C-1"));
      await contracts.record(contract("C-2"));
      offered = liveContracts("C-1", "C-2");
      credits = 70_000; // 70,000 - 40,000 >= 20,000; with C-1 committed: 70,000 - 40,000 - 40,000 < 20,000
      put(miner("A-1", "X1-MARKET"), miner("B-2", "X1-MARKET"));
      state.arm("live");
      const s = build();
      await s.forceTick();
      const claimed = [await tasks.get("A-1"), await tasks.get("B-2")].filter((t) => t?.contractId !== null);
      expect(claimed).toHaveLength(1);
      expect(claimed[0]?.shipSymbol).toBe("A-1"); // greedy walk order
      expect((await decisionsFor("B-2"))[0].detail).toMatchObject({ chosenKind: "none", committedCredits: 40_000 });
    });

    it("W16: a working ship's unbought contract stays reserved across the fleet; once its purchase is in the copy the reservation is gone", async () => {
      const contracts = new ContractRepo(pool, clock);
      await contracts.record(contract("C-W", { status: "assigned" }));
      await contracts.record(contract("C-1"));
      await contracts.record(contract("C-2"));
      offered = liveContracts("C-1", "C-2");
      // C-W reserves 40,000 while unbought: 110,000 - 40,000 - 40,000 >= 20,000 for one claim, not for a second.
      credits = 110_000;
      put(miner("A-WORK", "X1-MARKET"), miner("B-2", "X1-MARKET"), miner("C-3", "X1-MARKET"));
      await working("A-WORK", {
        taskKind: "contract",
        phase: "CONTRACT_TRAVEL_TO_MARKET",
        asteroidWaypoint: null,
        contractId: "C-W",
        tradeSymbol: "IRON_ORE",
        marketWaypoint: "X1-MARKET",
        waitingUntil: LATER, // in flight: it takes no step during the test
      });
      state.arm("live");
      const s = build();
      await s.forceTick();
      const claimed = async () => [await tasks.get("B-2"), await tasks.get("C-3")].filter((t) => t?.contractId !== null).map((t) => t?.shipSymbol);
      expect(await claimed()).toEqual(["B-2"]);
      expect((await decisionsFor("C-3"))[0].detail).toMatchObject({ chosenKind: "none", committedCredits: 80_000 });
      expect(calls.filter((c) => c.startsWith("purchase "))).toEqual([]);

      // The working ship's goods land in the copy: C-W reserves nothing more (the balance is left as it was, so only the
      // reservation moves). B-2's C-1 is still unbought in this tick's snapshot: 110,000 - 40,000 - 40,000 >= 20,000.
      update("A-WORK", (sh) => ({ ...sh, cargo: { ...sh.cargo, units: 10, inventory: [{ symbol: "IRON_ORE", units: 10 }] } }));
      await s.forceTick();
      expect((await tasks.get("C-3"))?.contractId).toBe("C-2");
      expect((await decisionsFor("C-3"))[0].detail).toMatchObject({ contractId: "C-2", miningDetail: { committedCredits: 40_000 } }); // newest first; a contract decision nests its block
    });

    it("a delivery earlier in the same walk keeps its unbought units reserved for a later ship's decision (fix 1)", async () => {
      await pool.query("UPDATE knob SET value = 5000 WHERE name = 'credit.reserveFloor'");
      const contracts = new ContractRepo(pool, clock);
      // C-W: 100 units, estimate 25,000. A-1 holds 40 of them and delivers them this tick: 60 stay to buy (15,000).
      await contracts.record(contract("C-W", { status: "assigned", unitsRequired: 100, expectedProfit: 75_000 }));
      // C-2: estimate 8,000. 20,000 - 15,000 - 8,000 < 5,000: it breaches the floor while 60 units stay unbought.
      await contracts.record(contract("C-2", { expectedProfit: 92_000 }));
      credits = 20_000;
      put(miner("A-1", "X1-MARKET"), miner("B-2", "X1-MARKET"));
      update("A-1", (sh) => ({ ...sh, cargo: { ...sh.cargo, capacity: 100, units: 40, inventory: [{ symbol: "IRON_ORE", units: 40 }] } }));
      await working("A-1", {
        taskKind: "contract",
        phase: "CONTRACT_DELIVER",
        asteroidWaypoint: null,
        contractId: "C-W",
        tradeSymbol: "IRON_ORE",
        marketWaypoint: "X1-MARKET",
      });
      state.arm("live");
      const s = build();
      await s.forceTick();
      expect(calls).toContain("deliver A-1");
      expect((await tasks.get("A-1"))?.unitsDelivered).toBe(40);
      expect((await tasks.get("B-2"))?.contractId).toBeNull();
      expect((await decisionsFor("B-2"))[0].detail).toMatchObject({ chosenKind: "none", committedCredits: 15_000 });
    });

    it("two ships that both want the same contract: one claim, one purchase", async () => {
      await new ContractRepo(pool, clock).record(contract("C-1"));
      put(miner("A-1", "X1-MARKET"), miner("B-2", "X1-MARKET"));
      offered = liveContracts("C-1");
      state.arm("live");
      const s = build();
      for (let i = 0; i < 6; i++) await s.forceTick();
      const rows = [await tasks.get("A-1"), await tasks.get("B-2")];
      expect(rows.filter((t) => t?.contractId === "C-1")).toHaveLength(1);
      expect(calls.filter((c) => c.startsWith("purchase "))).toHaveLength(1);
    });
  });

  describe("the walk under lifecycle changes", () => {
    beforeEach(async () => {
      put(miner("A-1"), miner("B-2"));
      await working("A-1");
      await working("B-2");
    });

    it("abort during ship A's call: ship B makes no call that tick", async () => {
      state.arm("live");
      const s = build();
      const held = holdCall("orbit A-1");
      const tick = s.forceTick();
      await held.atCall;
      state.abort();
      held.release();
      await tick;
      expect(actionsOf("B-2")).toEqual([]);
      expect(await eventsOf("mining_discarded_after_abort")).toHaveLength(1);
    });

    it("a switch to shadow during ship A's call: ship B makes no call that tick", async () => {
      state.arm("live");
      const s = build();
      const held = holdCall("orbit A-1");
      const tick = s.forceTick();
      await held.atCall;
      state.arm("shadow");
      held.release();
      await tick;
      expect(actionsOf("B-2")).toEqual([]);
    });

    it("pause during ship A's step: settled() answers after A's step, and B only resolves an elapsed wait", async () => {
      await working("B-2", { waitingUntil: LATER });
      state.arm("live");
      const s = build();
      const held = holdCall("orbit A-1");
      const tick = s.forceTick();
      await held.atCall;
      state.pause();
      let settled = false;
      const answered = s.settled().then(() => { settled = true; });
      await Promise.resolve();
      expect(settled).toBe(false); // A's step is still in flight
      held.release();
      await answered;
      expect((await tasks.get("A-1"))?.phase).toBe("TRAVEL_TO_ASTEROID"); // A's orbit landed
      await tick;
      expect(actionsOf("B-2")).toEqual([]); // its wait has not elapsed, and paused starts nothing
    });

    it("take of B during A's step: once settled() answers, B is never dispatched", async () => {
      state.arm("live");
      const s = build();
      const held = holdCall("orbit A-1");
      const tick = s.forceTick();
      await held.atCall;
      await tasks.takeManualControl("B-2");
      const answered = s.settled();
      held.release();
      await answered;
      await tick;
      await s.forceTick();
      expect(actionsOf("B-2")).toEqual([]);
    });

    it("ship A's step throws: ship B still advances, and the event names A", async () => {
      failing.set("orbit A-1", () => new Error("boom"));
      state.arm("live");
      const s = build();
      await s.forceTick();
      expect(actionsOf("B-2")).toEqual(["orbit B-2"]);
      const errors = await eventsOf("mining_tick_error");
      expect(errors.map((e) => e.detail.shipSymbol)).toEqual(["A-1"]);
    });
  });

  it("T1: idle ship A's planner throws during a replan: ship B is still assigned, the event names A, the replan is logged", async () => {
    const original = Object.getOwnPropertyDescriptor(Planner.prototype, "assignTarget")?.value as Planner["assignTarget"]; // the real method, called on the spied instance
    const assign = jest.spyOn(Planner.prototype, "assignTarget").mockImplementation(function (this: Planner, input) {
      if (input.ship.symbol === "A-1") return Promise.reject(new Error("boom"));
      return original.call(this, input);
    });
    try {
      put(miner("A-1"), miner("B-2"));
      await tasks.getOrCreate("A-1");
      await tasks.getOrCreate("B-2");
      state.arm("live");
      const s = build();
      s.requestReplan("test");
      await s.forceTick();
      expect((await decisionsFor("B-2")).length).toBe(1);
      expect(await decisionsFor("A-1")).toEqual([]);
      expect((await eventsOf("mining_tick_error")).map((e) => e.detail.shipSymbol)).toEqual(["A-1"]);
      expect(await eventsOf("replan_executed")).toHaveLength(1);
    } finally {
      assign.mockRestore();
    }
  });

  it("N ships failing denied each trip repeated_denied at the threshold, each under its own symbol", async () => {
    put(miner("A-1"), miner("B-2"));
    await working("A-1");
    await working("B-2");
    failing.set("orbit A-1", () => denied("A-1"));
    failing.set("orbit B-2", () => denied("B-2"));
    state.arm("live");
    const s = build();
    for (let i = 0; i < REPEATED_DENIED_THRESHOLD; i++) await s.forceTick();
    const tripped = await eventsOf(REPEATED_DENIED_EVENT);
    expect(tripped.map((e) => e.detail.shipSymbol).sort()).toEqual(["A-1", "B-2"]);
    expect(tripped[0].detail).not.toHaveProperty("configuredShipSymbol");
    // meta#137: the fifth denial of a ship's own action also takes the ship.
    expect((await tasks.get("A-1"))?.manual).toBe(true);
    expect((await tasks.get("B-2"))?.manual).toBe(true);
  });

  it("N pool ships over many ticks: one no-target pair per ship", async () => {
    await pool.query("UPDATE knob SET value = 0 WHERE name IN ('mine.taskWeight', 'scout.creditsPerRefresh')");
    put(miner("A-1"), miner("B-2"), probe("C-3"));
    state.arm("live");
    const s = build();
    for (let i = 0; i < 5; i++) await s.forceTick();
    for (const symbol of ["A-1", "B-2", "C-3"]) {
      expect(await decisionsFor(symbol)).toHaveLength(1);
      expect((await eventsOf("planner_no_viable_target")).filter((e) => e.detail.shipSymbol === symbol)).toHaveLength(1);
    }
  });

  describe("meta#137: the autopilot takes a ship after sustained denied", () => {
    const takenEvents = async () => eventsOf("ship_manual_control_taken");
    const denyTicks = async (s: FleetScheduler, n = REPEATED_DENIED_THRESHOLD) => {
      for (let i = 0; i < n; i++) await s.forceTick();
    };

    it("AC1 live: a working ship denied 5x is manual and idle, and repeated_denied_tripped is logged as before", async () => {
      put(miner("A-1"));
      await working("A-1");
      failing.set("orbit A-1", () => denied("A-1"));
      state.arm("live");
      const s = build();
      await denyTicks(s, REPEATED_DENIED_THRESHOLD - 1);
      expect((await tasks.get("A-1"))?.manual).toBe(false);
      await s.forceTick();
      expect(await tasks.get("A-1")).toMatchObject({ manual: true, asteroidWaypoint: null, contractId: null });
      expect(await eventsOf(REPEATED_DENIED_EVENT)).toHaveLength(1);
      expect(await eventsOf("manual_task_dropped")).toHaveLength(1);
    });

    it("AC5 live: the event carries the autopilot actor and the reason", async () => {
      put(miner("A-1"));
      await working("A-1");
      failing.set("orbit A-1", () => denied("A-1"));
      state.arm("live");
      await denyTicks(build());
      const taken = await takenEvents();
      expect(taken).toHaveLength(1);
      expect(taken[0].detail).toEqual({ shipSymbol: "A-1", actor: AUTOPILOT_ACTOR, reason: "repeated_denied" });
      expect(AUTOPILOT_ACTOR).toBe("system:autopilot");
    });

    it("AC5 live: a ship the operator took mid-streak gets no autopilot event", async () => {
      put(miner("A-1"));
      await working("A-1");
      failing.set("orbit A-1", () => denied("A-1"));
      state.arm("live");
      const s = build();
      await denyTicks(s, 2);
      await tasks.takeManualControl("A-1");
      await denyTicks(s, REPEATED_DENIED_THRESHOLD);
      expect(await takenEvents()).toEqual([]);
      expect((await tasks.get("A-1"))?.manual).toBe(true);
    });

    it("race live: the fifth denial also abandons a contract task holding delivered units: the contract is lowered once, one event", async () => {
      const contracts = new ContractRepo(pool, clock);
      await contracts.record(contract("C-W", { status: "assigned", unitsRequired: 10 }));
      put(miner("A-1"));
      const limit = (await new KnobRepo(pool).get("mine.failureRetryLimit")) * 100;
      await working("A-1", {
        taskKind: "contract",
        phase: "CONTRACT_TRAVEL_TO_MARKET",
        asteroidWaypoint: null,
        contractId: "C-W",
        tradeSymbol: "IRON_ORE",
        marketWaypoint: "X1-MARKET",
        unitsDelivered: 4,
        unrelatedFailureCount: limit - REPEATED_DENIED_THRESHOLD,
      });
      failing.set("orbit A-1", () => denied("A-1"));
      state.arm("live");
      const s = build();
      await denyTicks(s);
      expect(await tasks.get("A-1")).toMatchObject({ manual: true, asteroidWaypoint: null, contractId: null });
      expect(await contracts.get("C-W")).toMatchObject({ status: "accepted", unitsRequired: 6 });
      expect(await takenEvents()).toHaveLength(1);
      expect(await eventsOf("mining_task_failed")).toHaveLength(1);
      await denyTicks(s, 2);
      expect(await contracts.get("C-W")).toMatchObject({ unitsRequired: 6 });
    });

    it("race live: cargo at stake (the failure is only recorded): the task is dropped and the contract released once", async () => {
      const contracts = new ContractRepo(pool, clock);
      await contracts.record(contract("C-W", { status: "assigned", unitsRequired: 10 }));
      put(miner("A-1"));
      await working("A-1", {
        taskKind: "contract",
        phase: "CONTRACT_TRAVEL_TO_DESTINATION",
        asteroidWaypoint: null,
        contractId: "C-W",
        tradeSymbol: "IRON_ORE",
        marketWaypoint: "X1-MARKET",
        unitsDelivered: 4,
      });
      failing.set("orbit A-1", () => denied("A-1"));
      state.arm("live");
      const s = build();
      await denyTicks(s);
      expect(await tasks.get("A-1")).toMatchObject({ manual: true, asteroidWaypoint: null, contractId: null });
      expect(await contracts.get("C-W")).toMatchObject({ status: "accepted", unitsRequired: 6 });
      expect(await takenEvents()).toHaveLength(1);
    });

    it("AC2 live: the taken ship gets no further dispatch while the other ship progresses", async () => {
      put(miner("A-1"), miner("B-2"));
      await working("A-1");
      await working("B-2");
      failing.set("orbit A-1", () => denied("A-1"));
      state.arm("live");
      const s = build();
      await denyTicks(s);
      expect((await tasks.get("A-1"))?.manual).toBe(true);
      expect(actionsOf("B-2").length).toBeGreaterThan(0);
      calls.length = 0;
      await s.forceTick();
      await s.forceTick();
      expect(actionsOf("A-1")).toEqual([]);
      expect((await tasks.get("B-2"))?.manual).toBe(false);
    });

    it("AC3 live: four denials then a success, or four then another failure kind, stay on autopilot", async () => {
      put(miner("A-1"), miner("B-2"));
      await working("A-1");
      await working("B-2");
      failing.set("orbit A-1", () => denied("A-1"));
      failing.set("orbit B-2", () => denied("B-2"));
      state.arm("live");
      const s = build();
      await denyTicks(s, REPEATED_DENIED_THRESHOLD - 1);
      failing.delete("orbit A-1");
      failing.set("orbit B-2", () => new UpstreamCallError("POST /ships/B-2/orbit: 400 no", "rejected", "POST /ships/B-2/orbit: 400", { status: 400 }));
      await s.forceTick();
      failing.set("orbit B-2", () => denied("B-2"));
      await s.forceTick();
      expect((await tasks.get("A-1"))?.manual).toBe(false);
      expect((await tasks.get("B-2"))?.manual).toBe(false);
      expect(await takenEvents()).toEqual([]);
    });

    it("AC4 live: the flag survives a rebuild on the same database, and back to autopilot lets the next tick assign", async () => {
      put(miner("A-1"));
      await working("A-1");
      failing.set("orbit A-1", () => denied("A-1"));
      state.arm("live");
      const first = build();
      await denyTicks(first);
      expect((await tasks.get("A-1"))?.manual).toBe(true);
      await first.stop(); // releases the dispatch lock, as a restart does
      state = new AutopilotState();
      state.arm("live");
      const again = build();
      calls.length = 0;
      await again.forceTick();
      expect(actionsOf("A-1")).toEqual([]);
      expect((await tasks.get("A-1"))?.manual).toBe(true);
      failing.clear();
      await tasks.returnToAutopilot("A-1");
      await again.forceTick();
      const row = await tasks.get("A-1");
      if (row?.asteroidWaypoint == null) {
        const types = (await new EventLog(pool, clock).list(1000)).map((e) => `${e.type} ${JSON.stringify(e.detail)}`);
        throw new Error(`not assigned: ${JSON.stringify(row)} ${JSON.stringify(types.slice(0, 12))}`);
      }
      expect(row.manual).toBe(false);
    });

    it("AC6 shadow: five denials trip the event and the ship is not manual", async () => {
      put(miner("A-1"));
      failing.set("getSystemWaypoints", () => denied("A-1"));
      state.arm("shadow");
      const s = build();
      await denyTicks(s);
      expect(await eventsOf(REPEATED_DENIED_EVENT)).toHaveLength(1);
      expect((await tasks.get("A-1"))?.manual ?? false).toBe(false);
      expect(await takenEvents()).toEqual([]);
    });
  });
});
