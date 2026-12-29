import { ConfirmedCycles } from "../confirmedCycles";
import type { Pool } from "pg";
import { AutopilotState } from "../autopilotState";
import { ContractRepo, type ContractRecord } from "../contractRepo";
import { createPool, migrate } from "../db";
import { EventLog } from "../eventLog";
import type { Contract, ShipSnapshot } from "../gameClients";
import { KnobRepo } from "../knobs";
import { MarketIntelRepo } from "../marketIntelRepo";
import { ObservationRepo } from "../observations";
import type { Planner, TargetAssignment } from "../planner";
import { FleetScheduler } from "../scheduler";
import { ShipTaskRepo, type ShipTask } from "../shipTaskRepo";
import { FakeClock } from "../testSupport/fakeClock";
import { fakeGameClients, type FakeClients } from "../testSupport/fakeGameClients";
import { databaseUrl } from "../testSupport/databaseUrl";
import { resetDatabase } from "../testSupport/resetDatabase";

/**
 * meta#372: a ship that left agent-service's stored ship list (scrapped) gives
 * up its task in live mode, and a contract it was working is offered again
 * while it can still be delivered. Driven through `FleetScheduler.forceTick()`.
 */

const SHIP = "MINING-1";
const GONE = "GONE-2";
const GONE_TOO = "GONE-3";
const NOW = new Date("2026-01-01T00:00:00Z");
const LATER = new Date(NOW.getTime() + 3_600_000).toISOString();
const EARLIER = new Date(NOW.getTime() - 3_600_000).toISOString();

describe("the task of a ship that is gone (meta#372)", () => {
  let pool: Pool;
  let clock: FakeClock;
  let state: AutopilotState;
  let schedulers: FleetScheduler[];
  let fleet: () => Promise<ShipSnapshot[]>;
  let offered: () => Promise<Contract[]>;
  let assignments: (shipSymbol: string) => TargetAssignment;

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
    fleet = () => Promise.resolve([ship(SHIP)]);
    offered = () => Promise.resolve([]);
    assignments = (shipSymbol) => ({ kind: "none", detail: { shipSymbol } });
  });
  afterEach(async () => {
    for (const s of schedulers) await s.stop();
  });

  const ship = (symbol: string): ShipSnapshot => ({
    symbol,
    nav: { systemSymbol: "X1", waypointSymbol: "X1-BELT", status: "IN_ORBIT", route: { arrival: NOW.toISOString() } },
    cooldown: { expiration: null },
    fuel: { current: 100, capacity: 100 },
    cargo: { units: 0, capacity: 10, inventory: [] },
  });

  const gameContract = (over: { fulfilled?: boolean; deadline?: string } = {}): Contract => ({
    id: "C-1",
    factionSymbol: "COSMIC",
    type: "PROCUREMENT",
    terms: {
      deadline: over.deadline ?? LATER,
      payment: { onAccepted: 1, onFulfilled: 1 },
      deliver: [{ tradeSymbol: "IRON_ORE", destinationSymbol: "X1-DEST", unitsRequired: 30, unitsFulfilled: 10 }],
    },
    accepted: true,
    fulfilled: over.fulfilled ?? false,
    expiration: LATER,
    deadlineToAccept: EARLIER,
  });

  const record: ContractRecord = {
    contractId: "C-1",
    tradeSymbol: "IRON_ORE",
    destinationWaypoint: "X1-DEST",
    unitsRequired: 30,
    totalPayment: 10_000,
    status: "assigned",
    expectedProfit: 5_000,
    cycleHours: 1,
    travelDistance: 10,
    procurementMarket: "X1-MARKET",
    operatorAccepted: false,
  };

  /** The stored copy lists the contract, and our row has it assigned. */
  const assigned = async (copy: Contract[] = [gameContract()]) => {
    offered = () => Promise.resolve(copy);
    await contracts().record(record);
  };

  const planner = {
    openWalk: () => Promise.resolve({ shared: undefined, waypoints: new Map() }),
    canGetAway: () => Promise.resolve(true),
    assignTarget: (snapshot: ShipSnapshot) => Promise.resolve(assignments(snapshot.symbol)),
  } as unknown as Planner;

  const build = (): FleetScheduler => {
    const clients: FakeClients = fakeGameClients({
      getShips: () => fleet(),
      getContracts: () => offered(),
      getKnownSystems: () => Promise.resolve([{ symbol: "X1", charted: true }]),
    });
    const s = new FleetScheduler({ confirmed: new ConfirmedCycles(),
      state,
      tasks: new ShipTaskRepo(pool, clock),
      events: new EventLog(pool, clock),
      clients,
      clock,
      planner,
      knobs: new KnobRepo(pool),
      contracts: new ContractRepo(pool, clock),
      marketIntel: new MarketIntelRepo(pool, clock),
      observations: new ObservationRepo(pool, clock),
      pool,
      intervalMs: 100_000,
      replanIntervalMs: 300_000,
    });
    schedulers.push(s);
    s.start();
    return s;
  };

  const tasks = () => new ShipTaskRepo(pool, clock);
  const contracts = () => new ContractRepo(pool, clock);
  const eventsOf = async (type: string) => (await new EventLog(pool, clock).list(500)).filter((e) => e.type === type);
  const dropped = () => eventsOf("gone_ship_task_dropped");

  const seed = async (symbol: string, fields: Partial<ShipTask>): Promise<void> => {
    const base = await tasks().getOrCreate(symbol);
    await tasks().save({ ...base, ...fields });
  };
  const mining: Partial<ShipTask> = { taskKind: "mining", phase: "EXTRACT", asteroidWaypoint: "X1-BELT" };
  const working: Partial<ShipTask> = {
    taskKind: "contract",
    phase: "CONTRACT_DELIVER",
    contractId: "C-1",
    tradeSymbol: "IRON_ORE",
    marketWaypoint: "X1-MARKET",
    destinationWaypoint: "X1-DEST",
    unitsDelivered: 10,
  };
  const idleRow = { asteroidWaypoint: null, contractId: null };

  it.each(["armed", "paused"])("live %s: ends the task with one event, and a second tick adds none", async (status) => {
    state.arm("live");
    if (status === "paused") state.pause();
    const s = build();
    await seed(GONE, mining);

    await s.forceTick();
    await s.forceTick();

    expect(await tasks().get(GONE)).toMatchObject(idleRow);
    const events = await dropped();
    expect(events).toHaveLength(1);
    expect(events[0].detail).toEqual({ shipSymbol: GONE, taskKind: "mining", phase: "EXTRACT", contractId: null, unitsDelivered: 0, contractReleased: false });
  });

  it("offers a live contract again, delivered units kept, and a later tick assigns it to another ship", async () => {
    state.arm("live");
    state.pause();
    const s = build();
    await assigned();
    await seed(GONE, working);

    await s.forceTick();

    expect(await contracts().get("C-1")).toMatchObject({ status: "accepted", unitsRequired: 20 });
    expect((await dropped())[0].detail).toMatchObject({ shipSymbol: GONE, taskKind: "contract", contractId: "C-1", unitsDelivered: 10, contractReleased: true });

    const released = await contracts().get("C-1");
    if (released === null) throw new Error("contract row vanished");
    assignments = (shipSymbol) => ({ kind: "contract", contract: released, detail: { shipSymbol } });
    state.arm("live");
    await s.forceTick();

    expect(await tasks().get(SHIP)).toMatchObject({ taskKind: "contract", contractId: "C-1", unitsDelivered: 0 });
    expect((await contracts().get("C-1"))?.status).toBe("assigned");
    expect(await dropped()).toHaveLength(1);
  });

  it.each([
    ["fulfilled in the copy", [gameContract({ fulfilled: true })], "fulfilled"],
    ["past its deadline", [gameContract({ deadline: EARLIER })], "assigned"],
    ["missing from the copy", [], "assigned"],
  ] as [string, Contract[], string][])("a contract %s: the task ends and the contract is not offered again", async (_, copy, status) => {
    state.arm("live");
    const s = build();
    await assigned(copy);
    await seed(GONE, working);

    await s.forceTick();

    expect(await tasks().get(GONE)).toMatchObject(idleRow);
    expect(await contracts().get("C-1")).toMatchObject({ status, unitsRequired: 30 });
    expect(await contracts().listAccepted()).toEqual([]);
    expect((await dropped())[0].detail).toMatchObject({ contractId: "C-1", contractReleased: false });
  });

  it("contracts unreadable: that ship waits for the next tick, the other rows and ships are stepped in this one", async () => {
    state.arm("live");
    state.pause();
    const s = build();
    offered = () => Promise.reject(new Error("copy down"));
    await contracts().record(record);
    await seed(GONE, working);
    await seed(GONE_TOO, mining);
    await seed(SHIP, { ...mining, waitingUntil: NOW });
    await tasks().takeManualControl(SHIP); // its step is visible as the manual drop

    await s.forceTick();

    expect(await tasks().get(GONE)).toMatchObject({ contractId: "C-1", unitsDelivered: 10 });
    expect((await contracts().get("C-1"))?.status).toBe("assigned");
    expect(await tasks().get(GONE_TOO)).toMatchObject(idleRow);
    expect(await eventsOf("manual_task_dropped")).toHaveLength(1);
    expect((await eventsOf("mining_tick_error")).map((e) => e.detail.shipSymbol)).toEqual([GONE]);

    offered = () => Promise.resolve([gameContract()]);
    await s.forceTick();
    expect((await contracts().get("C-1"))?.status).toBe("accepted");
    expect(await dropped()).toHaveLength(2);
  });

  it.each([
    ["cannot be read", () => Promise.reject(new Error("agent-service down"))],
    ["is empty", () => Promise.resolve([])],
  ] as [string, () => Promise<ShipSnapshot[]>][])("releases nothing when the ship list %s", async (_, list) => {
    state.arm("live");
    const s = build();
    fleet = list;
    await seed(GONE, mining);

    await s.forceTick().catch(() => undefined);

    expect(await tasks().get(GONE)).toMatchObject({ asteroidWaypoint: "X1-BELT" });
    expect(await dropped()).toEqual([]);
  });

  it("shadow writes nothing; the first live tick releases", async () => {
    state.arm("shadow");
    const s = build();
    await assigned();
    await seed(GONE, working);

    await s.forceTick();

    expect(await tasks().get(GONE)).toMatchObject({ contractId: "C-1" });
    expect((await contracts().get("C-1"))?.status).toBe("assigned");
    expect(await dropped()).toEqual([]);

    state.arm("live");
    await s.forceTick();
    expect(await tasks().get(GONE)).toMatchObject(idleRow);
    expect(await dropped()).toHaveLength(1);
  });

  it("logs nothing for a gone ship with no task", async () => {
    state.arm("live");
    const s = build();
    await tasks().getOrCreate(GONE);

    await s.forceTick();

    expect(await dropped()).toEqual([]);
  });

  it("keeps the manual flag and the pin of the dead row", async () => {
    state.arm("live");
    const s = build();
    await seed(GONE, mining);
    await tasks().takeManualControl(GONE);
    await tasks().setPin(GONE, "mining");

    await s.forceTick();

    expect(await tasks().get(GONE)).toMatchObject({ ...idleRow, manual: true, pinnedKind: "mining" });
    expect(await dropped()).toHaveLength(1);
  });

  it.each([
    ["a switch to shadow", () => { state.arm("shadow"); }],
    ["an abort", () => { state.abort(); }],
  ] as [string, () => void][])("%s during the contracts read releases neither that row nor a later one", async (_, change) => {
    state.arm("live");
    const s = build();
    await assigned();
    offered = () => {
      change();
      return Promise.resolve([gameContract()]);
    };
    await seed(GONE, working);
    await seed(GONE_TOO, mining);

    await s.forceTick();

    expect(await tasks().get(GONE)).toMatchObject({ contractId: "C-1", unitsDelivered: 10 });
    expect((await contracts().get("C-1"))?.status).toBe("assigned");
    expect(await tasks().get(GONE_TOO)).toMatchObject({ asteroidWaypoint: "X1-BELT" });
    expect(await dropped()).toEqual([]);
  });
});
