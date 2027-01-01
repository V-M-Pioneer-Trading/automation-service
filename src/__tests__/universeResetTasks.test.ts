import type { Pool } from "pg";
import { AutopilotState } from "../autopilotState";
import { ConfirmedCycles, startConfirmedCycle } from "../confirmedCycles";
import { ContractRepo } from "../contractRepo";
import { createPool, migrate } from "../db";
import { EventLog } from "../eventLog";
import type { ShipSnapshot } from "../gameClients";
import { KnobRepo } from "../knobs";
import { MarketIntelRepo } from "../marketIntelRepo";
import { ObservationRepo } from "../observations";
import type { Planner } from "../planner";
import { FleetScheduler } from "../scheduler";
import { ShipTaskRepo, type ShipTask } from "../shipTaskRepo";
import { FakeClock } from "../testSupport/fakeClock";
import { fakeGameClients } from "../testSupport/fakeGameClients";
import { databaseUrl } from "../testSupport/databaseUrl";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Stub } from "../testSupport/stubServers";
import { readTradeNote, writeTradeNote } from "../tradeNote";
import { withTransaction } from "../transaction";
import { UniverseResetWatcher } from "../universeReset";

/**
 * meta#634: a ship keeps its symbol over a universe reset, but its hold is empty and the places of its task are gone.
 * Driven through `UniverseResetWatcher.forceTick()` and `FleetScheduler.forceTick()`.
 */

const SHIP = "MINING-1";
const NOW = new Date("2026-12-21T00:00:00Z");
const OLD = "2026-12-01T00:00:00Z";
const NEW = "2026-12-14T00:00:00Z";

/** The ship after a reset: same symbol, at its new headquarters, nothing aboard. No old waypoint exists. */
const reborn: ShipSnapshot = {
  symbol: SHIP,
  nav: { systemSymbol: "X2", waypointSymbol: "X2-HQ", status: "DOCKED", route: { arrival: NOW.toISOString() } },
  cooldown: { expiration: null },
  fuel: { current: 100, capacity: 100 },
  cargo: { units: 0, capacity: 10, inventory: [] },
};

describe("the tasks of the old universe after a reset (meta#634)", () => {
  let pool: Pool;
  let status: Stub;
  let resetDate: string;
  let clock: FakeClock;
  let state: AutopilotState;
  let schedulers: FleetScheduler[];
  let sent: string[];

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
    sent = [];
    resetDate = OLD;
    status = await startStub(() => ({ status: 200, body: JSON.stringify({ resetDate }) }));
  });
  afterEach(async () => {
    for (const s of schedulers) await s.stop();
    await status.close();
  });

  const build = (): FleetScheduler => {
    const send = (name: string) => (): Promise<never> => {
      sent.push(name);
      return Promise.reject(new Error(`${name} is not expected`));
    };
    const s = new FleetScheduler({
      confirmed: new ConfirmedCycles(),
      state,
      tasks: new ShipTaskRepo(pool, clock),
      events: new EventLog(pool, clock),
      clients: fakeGameClients({
        getShips: () => Promise.resolve([reborn]),
        getContracts: () => Promise.resolve([]),
        getKnownSystems: () => Promise.resolve([{ symbol: "X2", charted: true }]),
        getSystemWaypoints: () => Promise.resolve([{ symbol: "X2-HQ", type: "PLANET", x: 0, y: 0, traits: [] }]),
        navigate: send("navigate"),
        purchase: send("purchase"),
        sell: send("sell"),
        deliverContract: send("deliver"),
      }),
      clock,
      planner: {
        openWalk: () => Promise.resolve({ shared: undefined, waypoints: new Map() }),
        canGetAway: () => Promise.resolve(false),
        assignTarget: () => Promise.resolve({ kind: "none", detail: { shipSymbol: SHIP } }),
        holdRefused: () => undefined,
      } as unknown as Planner,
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
  const events = async (type: string) => (await new EventLog(pool, clock).list(500)).filter((e) => e.type === type);
  const watcher = () => new UniverseResetWatcher({ pool, clock, statusUrl: `${status.url}/auth/v1/status`, log: () => undefined });
  const resetHappens = async () => {
    const w = watcher();
    await w.forceTick();
    resetDate = NEW;
    await w.forceTick();
    await w.stop();
  };
  const seed = async (fields: Partial<ShipTask>) => {
    const base = await tasks().getOrCreate(SHIP);
    await tasks().save({ ...base, ...fields });
  };

  const mining: Partial<ShipTask> = { taskKind: "mining", phase: "TRAVEL_TO_MARKET", asteroidWaypoint: "X1-BELT", tradeSymbol: "IRON_ORE", marketWaypoint: "X1-MARKET" };
  const contract: Partial<ShipTask> = {
    taskKind: "contract",
    phase: "CONTRACT_TRAVEL_TO_DESTINATION",
    contractId: "C-1",
    tradeSymbol: "IRON_ORE",
    marketWaypoint: "X1-MARKET",
    destinationWaypoint: "X1-DEST",
    unitsDelivered: 10,
  };
  const scout: Partial<ShipTask> = { taskKind: "scout", phase: "SCOUT_TRAVEL", asteroidWaypoint: "X1-MARKET" };

  it.each([
    ["mining", mining],
    ["contract", contract],
    ["scout", scout],
  ])("ends a %s task, sends nothing for it and reports no failure", async (kind, fields) => {
    state.arm("live");
    const s = build();
    await seed(fields);
    await resetHappens();

    await s.forceTick();
    await s.forceTick();

    expect(await tasks().get(SHIP)).toMatchObject({ asteroidWaypoint: null, marketWaypoint: null, contractId: null, tradeSymbol: null });
    expect(await events("universe_reset_task_dropped")).toMatchObject([{ detail: { shipSymbol: SHIP, taskKind: kind } }]);
    expect(await events("mining_tick_error")).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("also while paused, in shadow, with an unclear purchase and a confirmed cycle: note, mark and cycle are gone", async () => {
    state.arm("shadow");
    state.pause();
    const s = build();
    await seed(contract);
    await tasks().ensureCycle(SHIP);
    await withTransaction(pool, (client) => startConfirmedCycle(client, clock, SHIP, { actor: null, continued: false }));
    await writeTradeNote(pool, SHIP, {
      action: "buy",
      good: "IRON_ORE",
      units: 10,
      waypoint: "X1-MARKET",
      heldBefore: 0,
      price: 50,
      contractId: "C-1",
      cycleId: null,
      more: false,
      sentAt: NOW.toISOString(),
    });
    await pool.query("UPDATE ship_task SET bought_cycle = cycle_id");
    await resetHappens();

    await s.forceTick();

    expect(await tasks().get(SHIP)).toMatchObject({ contractId: null, cycleId: null });
    expect(await readTradeNote(pool, SHIP)).toBeNull();
    const { rows } = await pool.query("SELECT confirmed_cycle, bought_cycle FROM ship_task");
    expect(rows).toEqual([{ confirmed_cycle: null, bought_cycle: null }]);
    expect(await events("cycle_ended")).toMatchObject([{ detail: { outcome: "universe-reset" } }]);
    expect(await events("trade_unclear_settled")).toEqual([]);
  });

  it("drops once: a task given after the reset stays", async () => {
    state.arm("live");
    state.pause();
    const s = build();
    await resetHappens();
    await s.forceTick();

    await seed({ ...mining, waitingUntil: new Date(NOW.getTime() + 3_600_000) });
    await s.forceTick();

    expect(await tasks().get(SHIP)).toMatchObject({ asteroidWaypoint: "X1-BELT" });
    expect(await events("universe_reset_task_dropped")).toEqual([]);
  });

  it("no reset, no drop: the first date seen is only stored", async () => {
    state.arm("live");
    state.pause();
    const s = build();
    await seed({ ...mining, waitingUntil: new Date(NOW.getTime() + 3_600_000) });
    const w = watcher();
    await w.forceTick();
    await w.forceTick();
    await w.stop();

    await s.forceTick();

    expect(await tasks().get(SHIP)).toMatchObject({ asteroidWaypoint: "X1-BELT" });
  });
});
