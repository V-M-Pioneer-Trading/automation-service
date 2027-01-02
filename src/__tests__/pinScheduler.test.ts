import { ConfirmedCycles } from "../confirmedCycles";
import type { Pool, PoolClient } from "pg";
import { AnomalyChecker } from "../anomaly";
import { AutopilotState } from "../autopilotState";
import { ContractRepo, type ContractRecord } from "../contractRepo";
import { createPool, migrate } from "../db";
import { EventLog } from "../eventLog";
import type { Contract, ShipSnapshot, WaypointSummary } from "../gameClients";
import { KnobRepo } from "../knobs";
import { MarketIntelRepo } from "../marketIntelRepo";
import { ObservationRepo } from "../observations";
import { Planner, type TargetAssignment } from "../planner";
import { FleetScheduler } from "../scheduler";
import { idleTask, ShipTaskRepo, type ShipTask, type TaskKind } from "../shipTaskRepo";
import { FakeClock } from "../testSupport/fakeClock";
import { fakeGameClients, type FakeClients } from "../testSupport/fakeGameClients";
import { databaseUrl } from "../testSupport/databaseUrl";
import { liveContracts } from "../testSupport/liveContracts";
import { resetDatabase } from "../testSupport/resetDatabase";

/**
 * meta#192: a pinned ship gets its kind of work or nothing. Driven through `FleetScheduler.forceTick()` with the fake
 * game clients, which record every call (an unstubbed one rejects).
 */

const SHIP = "MINING-1";
const NOW = new Date("2026-01-01T00:00:00Z");

describe("pinned ships and the scheduler (meta#192)", () => {
  let pool: Pool;
  let clock: FakeClock;
  let state: AutopilotState;
  let schedulers: FleetScheduler[];
  let calls: string[];
  let plannerPins: (TaskKind | null)[];
  let nextAssignment: TargetAssignment;
  let beforeAnswer: (() => Promise<void>) | null;
  let offered: Contract[];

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
    state = new AutopilotState();
    schedulers = [];
    calls = [];
    plannerPins = [];
    beforeAnswer = null;
    offered = [];
    nextAssignment = { kind: "mine", asteroidWaypoint: "X1-BELT", detail: { shipSymbol: SHIP } };
  });
  afterEach(async () => {
    for (const s of schedulers) await s.stop(); // releases the dispatch lock's pooled connection
  });

  const ship = (): ShipSnapshot => ({
    symbol: SHIP,
    nav: { systemSymbol: "X1", waypointSymbol: "X1-BELT", status: "IN_ORBIT", route: { arrival: NOW.toISOString() } },
    cooldown: { expiration: null },
    fuel: { current: 100, capacity: 100 },
    cargo: { units: 0, capacity: 10, inventory: [] },
  });

  const recordingClients = (): FakeClients =>
    fakeGameClients({
      getShips: () => {
        calls.push("getShips");
        return Promise.resolve([ship()]);
      },
      getContracts: () => {
        calls.push("getContracts");
        return Promise.resolve(offered);
      },
      // The store-only systems read every planning tick makes (meta#198); not recorded, the cases here are about the pin.
      getKnownSystems: () => Promise.resolve([{ symbol: "X1", charted: true }]),
      acceptContract: (id: string) => {
        calls.push(`acceptContract ${id}`);
        return Promise.reject(new Error("an accept must never be reached in these cases"));
      },
    });

  // The planner is not under test here: it answers whatever the test set, and counts as a call.
  const fakePlanner = {
    openWalk: () => Promise.resolve({ shared: undefined, waypoints: new Map() }),
    canGetAway: () => Promise.resolve(true),
    assignTarget: async (params: { pin?: TaskKind | null }) => {
      calls.push("planner");
      plannerPins.push(params.pin ?? null);
      await beforeAnswer?.();
      return nextAssignment;
    },
  } as unknown as Planner;

  const build = (planner: Planner = fakePlanner, clients: FakeClients = recordingClients(), replanIntervalMs = 300_000) => {
    const knobs = new KnobRepo(pool);
    const s = new FleetScheduler({ confirmed: new ConfirmedCycles(),
      state,
      tasks: new ShipTaskRepo(pool, clock),
      events: new EventLog(pool, clock),
      clients,
      clock,
      planner,
      knobs,
      contracts: new ContractRepo(pool, clock),
      marketIntel: new MarketIntelRepo(pool, clock),
      observations: new ObservationRepo(pool, clock),
      pool,
      intervalMs: 100_000,
      replanIntervalMs,
    });
    schedulers.push(s);
    s.start();
    return s;
  };

  const tasks = () => new ShipTaskRepo(pool, clock);
  const current = async (): Promise<ShipTask> => {
    const row = await tasks().get(SHIP);
    if (row === null) throw new Error("no ship_task row");
    return row;
  };
  const eventsOf = async (type: string) => (await new EventLog(pool, clock).list(500)).filter((e) => e.type === type);
  const pinTo = async (kind: TaskKind | null) => {
    await tasks().getOrCreate(SHIP);
    await tasks().setPin(SHIP, kind);
  };

  const unseenContract = (): Contract => ({
    id: "C-NEW",
    factionSymbol: "COSMIC",
    type: "PROCUREMENT",
    terms: { deadline: "2027-01-01T00:00:00Z", payment: { onAccepted: 10_000, onFulfilled: 90_000 }, deliver: [{ tradeSymbol: "IRON_ORE", destinationSymbol: "X1-DEST", unitsRequired: 10, unitsFulfilled: 0 }] },
    accepted: false,
    fulfilled: false,
    expiration: "2027-01-01T00:00:00Z",
    deadlineToAccept: "2027-01-01T00:00:00Z",
  });

  describe("every entry point passes the pin", () => {
    it("the tick: a pinned ship is decided with its pin, an unpinned one with none", async () => {
      state.arm("live");
      const s = build();
      await s.forceTick();
      expect(plannerPins).toEqual([null]);

      await tasks().save(idleTask(await current()));
      await pinTo("scout");
      await s.forceTick();
      expect(plannerPins).toEqual([null, "scout"]);
    });

    it("the fleet-wide replan", async () => {
      state.arm("live");
      const s = build();
      await pinTo("contract");
      s.requestReplan("manual");
      await s.forceTick();
      expect(plannerPins).toEqual(["contract"]);
      expect(await eventsOf("replan_executed")).toHaveLength(1);
    });

    it("the shadow preview, which never writes the row", async () => {
      state.arm("shadow");
      const s = build();
      await pinTo("scout");
      const before = await tasks().get(SHIP);
      await s.forceTick();
      expect(plannerPins).toEqual(["scout"]);
      expect(await eventsOf("planner_shadow_assignment")).toHaveLength(1);
      expect(await tasks().get(SHIP)).toEqual(before);
    });
  });

  describe("contract discovery accepts nothing for a ship pinned away from contracts", () => {
    beforeEach(() => {
      offered = [unseenContract()];
    });

    it.each<TaskKind>(["mining", "scout"])("tick, pinned to %s: no getContracts, no acceptContract", async (kind) => {
      state.arm("live");
      const s = build();
      await pinTo(kind);
      await s.forceTick();
      expect(calls).toEqual(["getShips", "planner"]);
    });

    // The pin commits while the step awaits the walk's systems read (meta#198: after the row read, before discovery):
    // the row read before it is stale, so discovery must read the pin again.
    const clientsPinningDuringSystemsRead = (): FakeClients => {
      const recording = recordingClients();
      return {
        ...recording,
        getKnownSystems: async () => {
          const answer = await recording.getKnownSystems();
          await tasks().setPin(SHIP, "mining");
          return answer;
        },
      };
    };

    it("tick, a pin committed after the row was read and before discovery: no getContracts, no acceptContract", async () => {
      state.arm("live");
      await tasks().getOrCreate(SHIP);
      const s = build(fakePlanner, clientsPinningDuringSystemsRead());
      await s.forceTick();
      expect(calls).toEqual(["getShips", "planner"]);
    });

    it("replan, a pin committed during its systems read: no getContracts, no acceptContract (the tick's fleet snapshot serves discovery and the assignment, meta#198)", async () => {
      state.arm("live");
      await tasks().getOrCreate(SHIP);
      const s = build(fakePlanner, clientsPinningDuringSystemsRead());
      s.requestReplan("manual");
      await s.forceTick();
      expect(calls).toEqual(["getShips", "planner"]);
    });

    it("tick, unpinned: discovery runs as before", async () => {
      offered = []; // nothing unseen: the read is what is counted, and the fake planner has no context to evaluate with
      state.arm("live");
      const s = build();
      await s.forceTick();
      expect(calls).toEqual(["getShips", "getContracts", "planner"]);
    });

    it("tick, pinned to contract: discovery runs", async () => {
      offered = [];
      state.arm("live");
      const s = build();
      await pinTo("contract");
      await s.forceTick();
      expect(calls).toContain("getContracts");
    });

    it("replan, every idle ship pinned away: no getContracts and no acceptContract", async () => {
      state.arm("live");
      const s = build();
      await pinTo("mining");
      s.requestReplan("manual");
      await s.forceTick();
      expect(calls).toEqual(["getShips", "planner"]);
      expect(calls.some((c) => c.startsWith("acceptContract"))).toBe(false);
    });

    it("replan, unpinned: discovery runs as before", async () => {
      offered = [];
      state.arm("live");
      const s = build();
      s.requestReplan("manual");
      await s.forceTick();
      expect(calls).toContain("getContracts");
    });
  });

  describe("the assignment write is the guard (no preemption, no stale decision)", () => {
    it("a pin set while the planner decides: another kind is discarded, the ship stays idle", async () => {
      state.arm("live");
      const s = build();
      beforeAnswer = async () => {
        await tasks().setPin(SHIP, "scout"); // committed before the assignment's lock
      };
      await tasks().getOrCreate(SHIP);
      await s.forceTick();

      expect(await tasks().get(SHIP)).toMatchObject({ asteroidWaypoint: null, pinnedKind: "scout" });
      expect(await eventsOf("planner_assignment")).toHaveLength(0);
      expect((await eventsOf("planner_discarded_pin_changed"))[0].detail).toEqual({ shipSymbol: SHIP, decidedKind: "mining", pinnedKind: "scout" });
    });

    it("a pin set while the planner decides that matches the decision lets it stand", async () => {
      state.arm("live");
      const s = build();
      beforeAnswer = async () => {
        await tasks().setPin(SHIP, "mining");
      };
      await tasks().getOrCreate(SHIP);
      await s.forceTick();
      expect(await tasks().get(SHIP)).toMatchObject({ asteroidWaypoint: "X1-BELT", pinnedKind: "mining" });
      expect(await eventsOf("planner_assignment")).toHaveLength(1);
    });

    it.each<[string, TargetAssignment]>([
      ["mine", { kind: "mine", asteroidWaypoint: "X1-BELT", detail: {} }],
      ["scout", { kind: "scout", scoutWaypoint: "X1-MARKET", detail: {} }],
    ])("covers the %s save as well as the contract one", async (_name, assignment) => {
      state.arm("live");
      const s = build();
      nextAssignment = assignment;
      const kind: TaskKind = assignment.kind === "mine" ? "contract" : "mining";
      beforeAnswer = async () => {
        await tasks().setPin(SHIP, kind);
      };
      await tasks().getOrCreate(SHIP);
      await s.forceTick();
      expect(await tasks().get(SHIP)).toMatchObject({ asteroidWaypoint: null, pinnedKind: kind });
    });

    it("a pin set while the planner decided a contract leaves the contract accepted for another ship", async () => {
      state.arm("live");
      const s = build();
      const record: ContractRecord = {
        contractId: "C-1", tradeSymbol: "IRON_ORE", destinationWaypoint: "X1-DEST", unitsRequired: 30, totalPayment: 10_000,
        status: "accepted", expectedProfit: 5_000, cycleHours: 1, travelDistance: 10, procurementMarket: "X1-MARKET", operatorAccepted: false,
      };
      await new ContractRepo(pool, clock).record(record);
      nextAssignment = { kind: "contract", contract: record, detail: {} };
      beforeAnswer = async () => {
        await tasks().setPin(SHIP, "mining");
      };
      await tasks().getOrCreate(SHIP);
      await s.forceTick();
      expect((await new ContractRepo(pool, clock).get("C-1"))?.status).toBe("accepted");
      expect(await tasks().get(SHIP)).toMatchObject({ contractId: null });
    });

    it("a pin committing after the assignment's lock lets that one assignment stand", async () => {
      state.arm("live");
      const s = build();
      await s.forceTick(); // assigned mining
      await tasks().setPin(SHIP, "scout");
      expect(await tasks().get(SHIP)).toMatchObject({ asteroidWaypoint: "X1-BELT", taskKind: "mining", pinnedKind: "scout" });
    });

    it("on a second connection: an uncommitted pin holds the assignment's lock, and the assignment then sees it", async () => {
      state.arm("live");
      const s = build();
      await tasks().getOrCreate(SHIP);
      const other: PoolClient = await pool.connect();
      try {
        await other.query("BEGIN");
        const repo = new ShipTaskRepo(other, clock);
        await repo.getForUpdate(SHIP);
        await repo.setPin(SHIP, "scout");

        const tick = s.forceTick(); // the planner answers at once; the write waits on the row lock
        let waiting = false;
        for (let i = 0; i < 200 && !waiting; i++) {
          const { rows } = await pool.query(
            `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%FROM ship_task%FOR UPDATE%'`
          );
          waiting = rows.length > 0;
          if (!waiting) await new Promise((r) => setImmediate(r));
        }
        expect(waiting).toBe(true);
        expect(await eventsOf("planner_assignment")).toHaveLength(0);

        await other.query("COMMIT");
        await tick;
      } finally {
        other.release();
      }
      expect(await tasks().get(SHIP)).toMatchObject({ asteroidWaypoint: null, pinnedKind: "scout" });
      expect(await eventsOf("planner_discarded_pin_changed")).toHaveLength(1);
    });

    it("a ship taken by hand while the planner decides is still discarded (meta#191)", async () => {
      state.arm("live");
      const s = build();
      beforeAnswer = async () => {
        await tasks().takeManualControl(SHIP);
      };
      await tasks().getOrCreate(SHIP);
      await s.forceTick();
      expect(await tasks().get(SHIP)).toMatchObject({ asteroidWaypoint: null, manual: true });
      expect(await eventsOf("planner_discarded_manual_ship")).toHaveLength(1);
      expect(await eventsOf("planner_assignment")).toHaveLength(0);
    });

    it("a task under way is untouched by a pin, and the pin outlives it", async () => {
      state.arm("live");
      const s = build();
      await s.forceTick();
      const running = await tasks().get(SHIP);
      await pinTo("contract");
      calls.length = 0;
      await s.forceTick();
      expect(calls).toEqual(["getShips"]); // the FSM's step, never the planner
      expect(await tasks().get(SHIP)).toMatchObject({ taskKind: running?.taskKind, asteroidWaypoint: running?.asteroidWaypoint, pinnedKind: "contract" });

      // The task completes (idleTask spreads the row): the pin is still there for the next decision.
      const done = await current();
      await tasks().save(idleTask(done));
      expect(await tasks().get(SHIP)).toMatchObject({ asteroidWaypoint: null, pinnedKind: "contract" });
      await s.forceTick();
      expect(plannerPins.at(-1)).toBe("contract");
    });

    it("save() and recordFailure() never write the pin", async () => {
      const row = await tasks().getOrCreate(SHIP);
      await tasks().setPin(SHIP, "scout");
      await tasks().save({ ...row, pinnedKind: null, phase: "SURVEY", asteroidWaypoint: "X1-BELT" });
      expect(await tasks().get(SHIP)).toMatchObject({ phase: "SURVEY", pinnedKind: "scout" });
      await tasks().recordFailure({ ...row, pinnedKind: null, failureCount: 2 });
      expect(await tasks().get(SHIP)).toMatchObject({ failureCount: 2, pinnedKind: "scout" });
    });
  });

  describe("a pinned ship with nothing viable waits, and says so once", () => {
    beforeEach(() => {
      nextAssignment = { kind: "none", detail: { shipSymbol: SHIP } };
    });

    it("one planner_assignment and one planner_no_viable_target per (ship, pin), however many ticks", async () => {
      state.arm("live");
      const s = build();
      await pinTo("contract");
      for (let i = 0; i < 4; i++) await s.forceTick();
      expect(await eventsOf("planner_assignment")).toHaveLength(1);
      const none = await eventsOf("planner_no_viable_target");
      expect(none).toHaveLength(1);
      expect(none[0].detail).toEqual({ shipSymbol: SHIP, pinnedKind: "contract" });
      // Still waiting on its pin, no fallback to another kind, row untouched.
      expect(await tasks().get(SHIP)).toMatchObject({ asteroidWaypoint: null, contractId: null, pinnedKind: "contract" });
    });

    it("a changed pin reports again, and so does the same pin after an assignment happened", async () => {
      state.arm("live");
      const s = build();
      await pinTo("contract");
      await s.forceTick();
      await s.forceTick();
      await pinTo("scout");
      await s.forceTick();
      expect(await eventsOf("planner_no_viable_target")).toHaveLength(2);

      nextAssignment = { kind: "scout", scoutWaypoint: "X1-MARKET", detail: {} };
      await s.forceTick(); // assigned: the report is forgotten
      await tasks().save(idleTask(await current()));
      nextAssignment = { kind: "none", detail: { shipSymbol: SHIP } };
      await s.forceTick();
      expect(await eventsOf("planner_no_viable_target")).toHaveLength(3);
    });

    it("unpinned reports once per spell too (meta#198 W7: a pool of idle ships must not log a pair each a tick), no pinnedKind key", async () => {
      state.arm("live");
      const s = build();
      await s.forceTick();
      await s.forceTick();
      expect(await eventsOf("planner_assignment")).toHaveLength(1);
      const none = await eventsOf("planner_no_viable_target");
      expect(none).toHaveLength(1);
      expect(none[0].detail).toEqual({ shipSymbol: SHIP });
    });

    it("the replan reports once as well", async () => {
      state.arm("live");
      const s = build();
      await pinTo("scout");
      for (let i = 0; i < 3; i++) {
        s.requestReplan("manual");
        clock.advance(3_600_000); // past the debounce
        await s.forceTick();
      }
      expect(await eventsOf("planner_no_viable_target")).toHaveLength(1);
      expect(await eventsOf("replan_executed")).toHaveLength(3);
    });
  });

  describe("anomaly: ship_idle", () => {
    const checks = async (task: ShipTask | null) => {
      const checker = new AnomalyChecker(clock, state, new MarketIntelRepo(pool, clock), new EventLog(pool, clock), null, new ShipTaskRepo(pool, clock));
      return task === null ? [] : checker.runShipChecks(SHIP, task, await new KnobRepo(pool).getValues());
    };

    it("a pinned ship with no task, idle for a day, raises no ship_idle; a pinned ship with a stuck task still does", async () => {
      state.arm("live");
      await pinTo("contract");
      clock.advance(24 * 3_600_000);
      const idle = await current();
      expect((await checks(idle)).map((c) => c.type)).not.toContain("ship_idle");
      // Nor does an unpinned pool ship (meta#198): no task, nothing stuck.
      expect((await checks({ ...idle, pinnedKind: null })).map((c) => c.type)).not.toContain("ship_idle");

      const stuck: ShipTask = { ...idle, taskKind: "mining", phase: "SURVEY", asteroidWaypoint: "X1-BELT" };
      const found = (await checks(stuck)).find((c) => c.type === "ship_idle");
      expect(found?.detail).toMatchObject({ pinnedKind: "contract" });
    });

    it("releasing the pin stamps updated_at, so the ship is not idle since before the pin", async () => {
      state.arm("live");
      await pinTo("contract");
      clock.advance(24 * 3_600_000);
      await tasks().setPin(SHIP, null);
      expect((await checks(await tasks().get(SHIP))).map((c) => c.type)).not.toContain("ship_idle");
    });
  });

  describe("restart (meta#192 criterion 2)", () => {
    const waypoint = (symbol: string, type: string, x: number, traits: string[] = []): WaypointSummary => ({
      symbol, type, x, y: 0, traits: traits.map((t) => ({ symbol: t })),
    });
    const rich: ContractRecord = {
      contractId: "C-RICH", tradeSymbol: "IRON_ORE", destinationWaypoint: "X1-MARKET", unitsRequired: 30, totalPayment: 100_000,
      status: "accepted", expectedProfit: 90_000, cycleHours: 1, travelDistance: 10, procurementMarket: "X1-MARKET", operatorAccepted: false,
    };

    const realBuild = () => {
      const clients = fakeGameClients({
        getShips: () => Promise.resolve([{ ...ship(), nav: { ...ship().nav, waypointSymbol: "X1-HOME" } }]),
        getContracts: () => Promise.resolve(liveContracts("C-RICH")),
        getKnownSystems: () => Promise.resolve([{ symbol: "X1", charted: true }]),
        getAgent: () => Promise.resolve({ credits: 1_000_000 }),
        getStoredMarket: (symbol: string) => Promise.resolve({ symbol, exchange: [{ symbol: "FUEL" }] }),
        getStoredMarkets: () => Promise.resolve(["X1-HOME", "X1-MARKET"].map((symbol) => ({ symbol, exchange: [{ symbol: "FUEL" }] }))),
        getSystemWaypoints: () =>
          Promise.resolve([waypoint("X1-HOME", "PLANET", 0, ["MARKETPLACE"]), waypoint("X1-BELT", "ASTEROID_FIELD", 20), waypoint("X1-MARKET", "PLANET", 10, ["MARKETPLACE"])]),
      });
      const planner = new Planner(clients, new KnobRepo(pool), new ObservationRepo(pool, clock), new ContractRepo(pool, clock), new MarketIntelRepo(pool, clock), new ShipTaskRepo(pool, clock));
      return build(planner, clients);
    };

    it("a pin survives a restart: the rebuilt app on the same database, re-armed live, still assigns only the pinned kind on a tick and on a replan, and shadow previews it", async () => {
      await resetDatabase(pool, { enableScouting: true });
      await new ContractRepo(pool, clock).record(rich);
      state.arm("live");
      const first = realBuild();
      await pinTo("mining");
      await first.forceTick();
      expect(await tasks().get(SHIP)).toMatchObject({ taskKind: "mining", asteroidWaypoint: "X1-BELT" });
      await first.stop();
      schedulers = [];

      // The restart: a new state (live never survives one), a new scheduler, the same database.
      state = new AutopilotState();
      await tasks().save(idleTask(await current()));
      state.arm("shadow");
      const shadow = realBuild();
      await shadow.forceTick();
      const [preview] = await eventsOf("planner_shadow_assignment");
      expect(preview.detail).toMatchObject({ chosenKind: "mine", pinnedKind: "mining" });
      expect(await tasks().get(SHIP)).toMatchObject({ asteroidWaypoint: null }); // shadow wrote nothing
      await shadow.stop();
      schedulers = [];

      state = new AutopilotState();
      state.arm("live");
      const live = realBuild();
      await live.forceTick();
      expect(await tasks().get(SHIP)).toMatchObject({ taskKind: "mining", contractId: null, pinnedKind: "mining" });

      // A replan with the richer contract still on offer.
      await tasks().save(idleTask(await current()));
      live.requestReplan("manual");
      await live.forceTick();
      expect(await tasks().get(SHIP)).toMatchObject({ taskKind: "mining", contractId: null, pinnedKind: "mining" });
      expect((await new ContractRepo(pool, clock).get("C-RICH"))?.status).toBe("accepted");

      // Released, the ship is assigned like any other: the higher score wins.
      await tasks().save(idleTask(await current()));
      await tasks().setPin(SHIP, null);
      await live.forceTick();
      expect(await tasks().get(SHIP)).toMatchObject({ taskKind: "contract", contractId: "C-RICH", pinnedKind: null });
    });
  });
});
