import { ConfirmedCycles } from "../confirmedCycles";
import type { Pool } from "pg";
import { AnomalyChecker } from "../anomaly";
import { AutopilotState } from "../autopilotState";
import { ContractRepo, type ContractRecord } from "../contractRepo";
import { createPool, migrate } from "../db";
import { EventLog } from "../eventLog";
import { TASK_EVENT_PREDICATE } from "../fleetEvents";
import type { ShipSnapshot } from "../gameClients";
import { KnobRepo } from "../knobs";
import { dropManualTask } from "../manualTaskDrop";
import { MarketIntelRepo } from "../marketIntelRepo";
import { ObservationRepo } from "../observations";
import type { Planner, TargetAssignment } from "../planner";
import { FleetScheduler } from "../scheduler";
import { ShipTaskRepo, type ShipTask } from "../shipTaskRepo";
import { FakeClock } from "../testSupport/fakeClock";
import { fakeGameClients, type FakeClients } from "../testSupport/fakeGameClients";
import { databaseUrl } from "../testSupport/databaseUrl";
import { resetDatabase } from "../testSupport/resetDatabase";
import { withTransaction } from "../transaction";

/**
 * meta#191: a manual ship is the operator's. The scheduler skips it at every
 * entry point (tick, shadow, replan, assignment), drops the task it still
 * holds in live mode and releases a claimed contract; the anomaly checks do
 * not page about it. Driven through `FleetScheduler.forceTick()` with the fake
 * game clients, which record every call.
 */

const SHIP = "MINING-1";
const OTHER = "OTHER-7";
const NOW = new Date("2026-01-01T00:00:00Z");
const LATER = new Date(NOW.getTime() + 3_600_000).toISOString();

describe("manual ships and the scheduler (meta#191)", () => {
  let pool: Pool;
  let clock: FakeClock;
  let state: AutopilotState;
  let schedulers: FleetScheduler[];
  let calls: string[];
  let nextAssignment: TargetAssignment;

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
    nextAssignment = { kind: "mine", asteroidWaypoint: "X1-BELT", detail: { shipSymbol: SHIP } };
  });
  afterEach(async () => {
    for (const s of schedulers) await s.stop(); // releases the dispatch lock's pooled connection
  });

  const ship = (overrides: Partial<ShipSnapshot["nav"]> = {}): ShipSnapshot => ({
    symbol: SHIP,
    nav: { systemSymbol: "X1", waypointSymbol: "X1-BELT", status: "IN_ORBIT", route: { arrival: NOW.toISOString() }, ...overrides },
    cooldown: { expiration: null },
    fuel: { current: 100, capacity: 100 },
    cargo: { units: 0, capacity: 10, inventory: [] },
  });

  /** Every call recorded; the fleet read and an empty contract list answered, anything else rejects (fakeGameClients). */
  const recordingClients = (extra: Partial<FakeClients> = {}): FakeClients =>
    fakeGameClients({
      getShips: () => {
        calls.push("getShips");
        return Promise.resolve([ship()]);
      },
      getContracts: () => {
        calls.push("getContracts");
        return Promise.resolve([]);
      },
      // meta#198: the planner runs only in a charted system; a store read, not counted here.
      getKnownSystems: () => Promise.resolve([{ symbol: "X1", charted: true }]),
      ...extra,
    });

  // The planner is not under test here: it answers whatever the test set, and counts as a call.
  const planner = {
    openWalk: () => Promise.resolve({ shared: undefined, waypoints: new Map() }),
    canGetAway: () => Promise.resolve(true),
    assignTarget: () => {
      calls.push("planner");
      return Promise.resolve(nextAssignment);
    },
  } as unknown as Planner;
  /** Every call but the tick's fleet read (meta#198: one `getShips` per tick whatever the ships' state). */
  const shipCalls = () => calls.filter((c) => c !== "getShips");

  const build = (clients: FakeClients = recordingClients(), replanIntervalMs = 300_000) => {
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
  const contracts = () => new ContractRepo(pool, clock);
  const eventsOf = async (type: string) => (await new EventLog(pool, clock).list(500)).filter((e) => e.type === type);

  const seed = async (fields: Partial<ShipTask>): Promise<void> => {
    const base = await tasks().getOrCreate(SHIP);
    await tasks().save({ ...base, ...fields });
  };

  const contract = (overrides: Partial<ContractRecord> = {}): ContractRecord => ({
    contractId: "C-1",
    tradeSymbol: "IRON_ORE",
    destinationWaypoint: "X1-DEST",
    unitsRequired: 30,
    totalPayment: 10_000,
    status: "assigned",
    expectedProfit: 5_000,
    cycleHours: 1,
    travelDistance: 10,
    procurementMarket: "X1-MARKET", operatorAccepted: false,
    ...overrides,
  });

  const contractTaskAt = (phase: ShipTask["phase"], unitsDelivered: number): Partial<ShipTask> => ({
    taskKind: "contract",
    phase,
    contractId: "C-1",
    tradeSymbol: "IRON_ORE",
    marketWaypoint: "X1-MARKET",
    destinationWaypoint: "X1-DEST",
    asteroidWaypoint: null,
    unitsDelivered,
  });

  const back = (symbol = SHIP) =>
    withTransaction(pool, async (client) => {
      await dropManualTask(client, clock, symbol);
      return new ShipTaskRepo(client, clock).returnToAutopilot(symbol);
    });

  describe("tick", () => {
    it.each([
      ["waiting on a flight", { taskKind: "mining", phase: "TRAVEL_TO_ASTEROID", asteroidWaypoint: "X1-BELT", waitingUntil: new Date(LATER) }],
      ["at SELL with cargo aboard", { taskKind: "mining", phase: "SELL", asteroidWaypoint: "X1-BELT", marketWaypoint: "X1-MARKET", tradeSymbol: "IRON_ORE" }],
    ] as [string, Partial<ShipTask>][])("live armed, mining task %s: take → tick drops it, no game call", async (_, fields) => {
      state.arm("live");
      const s = build();
      await seed(fields);
      await tasks().takeManualControl(SHIP);

      await s.forceTick();

      expect(shipCalls()).toEqual([]);
      const task = await tasks().get(SHIP);
      expect(task).toMatchObject({ manual: true, asteroidWaypoint: null, contractId: null, tradeSymbol: null });
      expect((await tasks().listAll()).map((t) => t.manual)).toEqual([true]);
      const dropped = await eventsOf("manual_task_dropped");
      expect(dropped).toHaveLength(1);
      expect(dropped[0].detail).toMatchObject({ shipSymbol: SHIP, taskKind: "mining", phase: fields.phase });

      // Dropped once: the next tick finds the row idle and does nothing at all.
      await s.forceTick();
      expect(shipCalls()).toEqual([]);
      expect(await eventsOf("manual_task_dropped")).toHaveLength(1);
    });

    it.each([
      ["CONTRACT_PURCHASE", 0, 30, "CONTRACT_TRAVEL_TO_MARKET"],
      ["CONTRACT_DELIVER", 10, 20, "CONTRACT_TRAVEL_TO_MARKET"],
      ["CONTRACT_FULFILL", 30, 0, "CONTRACT_FULFILL"],
    ] as [ShipTask["phase"], number, number, ShipTask["phase"]][])(
      "contract task at %s (%i delivered): released accepted owing %i, and its next assignment starts at %s",
      async (phase, delivered, owed, nextPhase) => {
        state.arm("live");
        const s = build();
        await contracts().record(contract());
        await seed(contractTaskAt(phase, delivered));
        await tasks().takeManualControl(SHIP);

        await s.forceTick();

        expect(shipCalls()).toEqual([]);
        expect(await contracts().get("C-1")).toMatchObject({ status: "accepted", unitsRequired: owed });
        // Another ship can take it: the planner's candidate list shows it.
        expect((await contracts().listAccepted()).map((c) => c.contractId)).toEqual(["C-1"]);
        expect((await eventsOf("manual_task_dropped"))[0].detail).toMatchObject({ contractId: "C-1", unitsDelivered: delivered });

        // Back, and the planner picks the released contract again.
        await back();
        const released = await contracts().get("C-1");
        if (released === null) throw new Error("contract row vanished");
        nextAssignment = { kind: "contract", contract: released, detail: { shipSymbol: SHIP } };
        await s.forceTick();
        expect(await tasks().get(SHIP)).toMatchObject({ taskKind: "contract", contractId: "C-1", phase: nextPhase, unitsDelivered: 0 });
        expect((await contracts().get("C-1"))?.status).toBe("assigned");
      }
    );

    it("paused live: the drop still happens, nothing is dispatched", async () => {
      state.arm("live");
      state.pause();
      const s = build();
      await seed({ taskKind: "mining", phase: "EXTRACT", asteroidWaypoint: "X1-BELT", waitingUntil: NOW });
      await tasks().takeManualControl(SHIP);

      await s.forceTick();

      expect(shipCalls()).toEqual([]);
      expect((await tasks().get(SHIP))?.asteroidWaypoint).toBeNull();
      expect(await eventsOf("manual_task_dropped")).toHaveLength(1);
    });

    it("shadow armed: no ship call, no shadow decision logged, and the row is left alone", async () => {
      state.arm("shadow");
      const s = build();
      await seed({ taskKind: "mining", phase: "SURVEY", asteroidWaypoint: "X1-BELT" });
      await tasks().takeManualControl(SHIP);

      await s.forceTick();

      expect(shipCalls()).toEqual([]);
      expect(await eventsOf("planner_shadow_assignment")).toHaveLength(0);
      expect(await eventsOf("manual_task_dropped")).toHaveLength(0);
      expect((await tasks().get(SHIP))?.phase).toBe("SURVEY");
    });

    it("back, then the next tick assigns the ship a task", async () => {
      state.arm("live");
      const s = build();
      await tasks().takeManualControl(SHIP);
      await s.forceTick();
      expect(shipCalls()).toEqual([]);

      await back();
      await s.forceTick();

      expect(calls).toEqual(["getShips", "getShips", "getContracts", "planner"]); // one fleet read per tick
      expect(await tasks().get(SHIP)).toMatchObject({ manual: false, taskKind: "mining", asteroidWaypoint: "X1-BELT" });
      expect(await eventsOf("planner_assignment")).toHaveLength(1);
    });

    it("the flag survives pause, abort, re-arm and a new scheduler on the same database", async () => {
      state.arm("live");
      const s = build();
      await seed({ taskKind: "mining", phase: "SURVEY", asteroidWaypoint: "X1-BELT" });
      await tasks().takeManualControl(SHIP);
      await s.forceTick();

      state.pause();
      await s.forceTick();
      state.abort();
      await s.forceTick();
      state.arm("live");
      await s.forceTick();
      await s.stop();
      schedulers = [];
      await build().forceTick();

      expect(shipCalls()).toEqual([]);
      expect((await tasks().get(SHIP))?.manual).toBe(true);
    });
  });

  describe("the flag's own invariants", () => {
    it("save() and recordFailure() leave manual untouched on a manual row", async () => {
      // The scheduler writes manual rows now (the drop, an in-flight tick's save): neither write may clear the flag.
      await tasks().getOrCreate(SHIP);
      const { task } = await tasks().takeManualControl(SHIP);
      const stale: ShipTask = { ...task, manual: false, phase: "SURVEY", asteroidWaypoint: "X1-BELT" };

      await tasks().save(stale);
      expect(await tasks().get(SHIP)).toMatchObject({ manual: true, phase: "SURVEY" });

      await tasks().recordFailure({ ...stale, failureCount: 2, unrelatedFailureCount: 1 });
      expect(await tasks().get(SHIP)).toMatchObject({ manual: true, failureCount: 2, unrelatedFailureCount: 1 });
    });

    it("dropManualTask leaves a ship that is not manual alone, task and contract included", async () => {
      await contracts().record(contract());
      await seed(contractTaskAt("CONTRACT_DELIVER", 10));

      expect(await withTransaction(pool, (client) => dropManualTask(client, clock, SHIP))).toBe(false);
      // Back on a ship the operator never took: answers, drops nothing.
      expect(await back()).toMatchObject({ changed: false });

      expect(await tasks().get(SHIP)).toMatchObject({ manual: false, contractId: "C-1", phase: "CONTRACT_DELIVER", unitsDelivered: 10 });
      expect(await contracts().get("C-1")).toMatchObject({ status: "assigned", unitsRequired: 30 });
      expect(await eventsOf("manual_task_dropped")).toHaveLength(0);
    });

    it("dropManualTask on a manual row already idle is a no-op: no release, no subtraction, no event", async () => {
      await contracts().record(contract({ status: "accepted", unitsRequired: 20 }));
      await seed({ manual: false });
      await tasks().takeManualControl(SHIP);

      expect(await withTransaction(pool, (client) => dropManualTask(client, clock, SHIP))).toBe(false);
      expect(await contracts().get("C-1")).toMatchObject({ status: "accepted", unitsRequired: 20 });
      expect(await eventsOf("manual_task_dropped")).toHaveLength(0);
    });

    it("the tick's drop, then back's drop on the same row: the delivered units are subtracted once", async () => {
      state.arm("live");
      const s = build();
      await contracts().record(contract());
      await seed(contractTaskAt("CONTRACT_DELIVER", 10));
      await tasks().takeManualControl(SHIP);

      await s.forceTick();
      expect(await back()).toMatchObject({ changed: true });

      expect(shipCalls()).toEqual([]);
      expect(await contracts().get("C-1")).toMatchObject({ status: "accepted", unitsRequired: 20 });
      expect(await eventsOf("manual_task_dropped")).toHaveLength(1);
      expect(await tasks().get(SHIP)).toMatchObject({ manual: false, contractId: null, unitsDelivered: 0 });
    });

    it("TASK_EVENT_PREDICATE counts none of the new event names as task progress", async () => {
      const { rows } = await pool.query<{ type: string; counted: boolean }>(
        `SELECT type, ${TASK_EVENT_PREDICATE} AS counted
         FROM (VALUES ('ship_manual_control_taken'), ('ship_manual_control_returned'), ('manual_task_dropped'),
                      ('planner_discarded_manual_ship'), ('mining_extract')) AS t(type)
         ORDER BY type`
      );
      expect(rows).toEqual([
        { type: "manual_task_dropped", counted: false },
        // The control: the predicate does count a real task event.
        { type: "mining_extract", counted: true },
        { type: "planner_discarded_manual_ship", counted: false },
        { type: "ship_manual_control_returned", counted: false },
        { type: "ship_manual_control_taken", counted: false },
      ]);
    });
  });

  describe("replan", () => {
    it("listIdle leaves out a manual idle ship", async () => {
      await tasks().getOrCreate(SHIP);
      await tasks().takeManualControl(SHIP);
      expect(await tasks().listIdle([SHIP])).toEqual([]);
    });

    it("a due replan with the ship manual: nothing considered, nothing assigned, no game call", async () => {
      state.arm("live");
      const s = build(recordingClients(), 0); // every tick is due a replan
      await tasks().takeManualControl(SHIP);

      await s.forceTick();

      expect(shipCalls()).toEqual([]);
      expect(await eventsOf("planner_assignment")).toHaveLength(0);
      expect((await tasks().get(SHIP))?.asteroidWaypoint).toBeNull();
    });

    it("a manual row for another ship is not reported as a leftover", async () => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        state.arm("live");
        const s = build(recordingClients(), 0);
        await seed({ taskKind: "mining", phase: "EXTRACT", asteroidWaypoint: "X1-BELT", waitingUntil: new Date(LATER) });
        await tasks().takeManualControl(OTHER);

        await s.forceTick();

        expect(warn).not.toHaveBeenCalled();
        const executed = await eventsOf("replan_executed");
        expect(executed).toHaveLength(1);
        expect(executed[0].detail.shipsConsidered).toBe(0);
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe("assignTarget", () => {
    it("a ship taken while the planner decides is not assigned and claims no contract", async () => {
      state.arm("live");
      await contracts().record(contract({ status: "accepted" }));
      const accepted = await contracts().get("C-1");
      if (accepted === null) throw new Error("contract row missing");
      nextAssignment = { kind: "contract", contract: accepted, detail: { shipSymbol: SHIP } };
      const deciding = {
        openWalk: () => Promise.resolve({ shared: undefined, waypoints: new Map() }),
        canGetAway: () => Promise.resolve(true),
        assignTarget: async () => {
          await tasks().takeManualControl(SHIP); // the flag lands during the planner's await
          return nextAssignment;
        },
      } as unknown as Planner;
      const s = new FleetScheduler({ confirmed: new ConfirmedCycles(),
        state,
        tasks: tasks(),
        events: new EventLog(pool, clock),
        clients: recordingClients(),
        clock,
        planner: deciding,
        knobs: new KnobRepo(pool),
        contracts: contracts(),
        marketIntel: new MarketIntelRepo(pool, clock),
        observations: new ObservationRepo(pool, clock),
        pool,
        intervalMs: 100_000,
        replanIntervalMs: 300_000,
      });
      schedulers.push(s);
      s.start();
      await tasks().getOrCreate(SHIP);

      await s.forceTick();

      expect(await tasks().get(SHIP)).toMatchObject({ manual: true, contractId: null, asteroidWaypoint: null });
      expect((await contracts().get("C-1"))?.status).toBe("accepted");
      expect(await eventsOf("planner_assignment")).toHaveLength(0);
      expect(await eventsOf("planner_discarded_manual_ship")).toHaveLength(1);
    });
  });

  describe("a tick in flight when the flag lands", () => {
    it("settled() resolves only after that tick; its one action lands, and the next tick dispatches nothing", async () => {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let dispatched: () => void = () => undefined;
      const inFlight = new Promise<void>((resolve) => {
        dispatched = resolve;
      });
      const clients = recordingClients({
        survey: async (symbol: string) => {
          calls.push(`survey ${symbol}`);
          dispatched();
          await gate;
          return { data: { surveys: [], cooldown: { expiration: LATER } } };
        },
      });
      state.arm("live");
      const s = build(clients);
      await seed({ taskKind: "mining", phase: "SURVEY", asteroidWaypoint: "X1-BELT" });

      const tick = s.forceTick();
      await inFlight; // the survey call is out and has not answered
      await tasks().takeManualControl(SHIP);
      let settled = false;
      const settling = s.settled().then(() => {
        settled = true;
      });
      // Drain every queued callback (no timer, no sleep): settled() is still waiting on the blocked tick.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);

      release();
      await Promise.all([tick, settling]);
      expect(settled).toBe(true);
      // The in-flight survey landed, as a pause would have let it.
      expect(await eventsOf("mining_survey")).toHaveLength(1);
      expect(calls).toEqual(["getShips", `survey ${SHIP}`]);

      calls = [];
      await s.forceTick();
      expect(shipCalls()).toEqual([]);
      expect(await tasks().get(SHIP)).toMatchObject({ manual: true, asteroidWaypoint: null });
      expect(await eventsOf("manual_task_dropped")).toHaveLength(1);
    });

    it("settled() resolves at once with no tick in flight, and starts none", async () => {
      state.arm("live");
      const s = build();
      await s.settled();
      expect(shipCalls()).toEqual([]);
    });
  });

  describe("anomaly checks", () => {
    const checks = async (task: ShipTask | null) => {
      const checker = new AnomalyChecker(clock, state, new MarketIntelRepo(pool, clock), new EventLog(pool, clock), null, new ShipTaskRepo(pool, clock));
      const types = (task === null ? [] : checker.runShipChecks(SHIP, task, await new KnobRepo(pool).getValues())).map((c) => c.type);
      return types;
    };

    it("a manual ship idle for a day raises no ship_idle; the same ship under the autopilot does", async () => {
      state.arm("live");
      await seed({ taskKind: "mining", phase: "SURVEY", asteroidWaypoint: "X1-BELT" });
      clock.advance(24 * 3_600_000);
      const driven = await tasks().get(SHIP);
      if (driven === null) throw new Error("row missing");
      expect(await checks(driven)).toContain("ship_idle");
      expect(await checks({ ...driven, manual: true })).not.toContain("ship_idle");
    });

    it("failure counters over the limit raise no consecutive_failures for a manual ship", async () => {
      state.arm("live");
      await seed({ taskKind: "mining", phase: "SURVEY", asteroidWaypoint: "X1-BELT", failureCount: 50, unrelatedFailureCount: 50 });
      const driven = await tasks().get(SHIP);
      if (driven === null) throw new Error("row missing");
      expect(await checks(driven)).toContain("consecutive_failures");
      expect(await checks({ ...driven, manual: true })).not.toContain("consecutive_failures");
    });

    it("back stamps updated_at, so no ship_idle right after a long manual spell", async () => {
      state.arm("live");
      await tasks().getOrCreate(SHIP);
      await tasks().takeManualControl(SHIP);
      clock.advance(24 * 3_600_000);
      const returned = await back();
      expect(returned?.changed).toBe(true);
      expect(await checks((await tasks().get(SHIP)) ?? null)).not.toContain("ship_idle");
    });
  });
});
