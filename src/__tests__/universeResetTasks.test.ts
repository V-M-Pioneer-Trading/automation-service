import type { Pool } from "pg";
import { AutopilotState } from "../autopilotState";
import { ConfirmedCycles, startConfirmedCycle } from "../confirmedCycles";
import { ContractRepo } from "../contractRepo";
import { createPool, migrate } from "../db";
import { EventLog } from "../eventLog";
import type { GameClients, ShipSnapshot } from "../gameClients";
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
  /** Replaces the status answer built from `resetDate`. */
  let reply: { status: number; body: string } | null;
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
    reply = null;
    status = await startStub(() => reply ?? { status: 200, body: JSON.stringify({ resetDate }) });
  });
  afterEach(async () => {
    for (const s of schedulers) await s.stop();
    await status.close();
  });

  const build = (over: Partial<GameClients> = {}): FleetScheduler => {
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
        ...over,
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
  const siphon: Partial<ShipTask> = { taskKind: "siphon", phase: "SIPHON_TRAVEL_TO_MARKET", asteroidWaypoint: "X1-GIANT", tradeSymbol: "LIQUID_HYDROGEN", marketWaypoint: "X1-MARKET" };
  const construction: Partial<ShipTask> = { taskKind: "construction", phase: "CONSTRUCTION_TRAVEL_TO_SITE", asteroidWaypoint: "X1-GATE", tradeSymbol: "IRON_ORE", marketWaypoint: "X1-MARKET", destinationWaypoint: "X1-GATE" };
  const scout: Partial<ShipTask> = { taskKind: "scout", phase: "SCOUT_TRAVEL", asteroidWaypoint: "X1-MARKET" };

  const trade: Partial<ShipTask> = {
    taskKind: "trade",
    phase: "TRADE_TRAVEL_TO_SELL",
    asteroidWaypoint: "X1-MARKET",
    tradeSymbol: "IRON_ORE",
    marketWaypoint: "X1-MARKET",
    destinationWaypoint: "X1-SELL",
    trade: { budget: 5000, share: 1, minMarginPercent: 0, maxPriceAgeMs: 60_000, spent: 1000, unitsBought: 10, rerouted: false, estimated: false },
  };

  it.each([
    ["mining", mining],
    ["contract", contract],
    ["scout", scout],
    ["siphon", siphon],
    ["construction", construction],
    ["trade", trade],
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
    // meta#483: what a trade of the old universe spent is no loss to report.
    expect(await events("trade_loss")).toEqual([]);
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

  /** A ship at work with goods aboard: what a wrong drop would strand. */
  const loaded: Partial<ShipTask> = { ...contract, waitingUntil: new Date(NOW.getTime() + 3_600_000) };
  const body = (resetDate: unknown) => JSON.stringify({ resetDate });

  it.each<[string, { status: number; body: string }]>([
    ["an error answer", { status: 500, body: body(NEW) }],
    ["a redirect", { status: 302, body: "" }],
    ["a cut body", { status: 200, body: body(NEW).slice(0, 20) }],
    ["a body without the date (a token stored anew)", { status: 200, body: "{}" }],
    ["a null date", { status: 200, body: body(null) }],
    ["half a date", { status: 200, body: body("2026-12") }],
    ["an older date, late", { status: 200, body: body("2026-11-01T00:00:00Z") }],
    ["the same date written otherwise (a renewed token)", { status: 200, body: body("2026-12-01") }],
  ])("keeps a loaded task on %s, and on the same date after it", async (_, answer) => {
    state.arm("live");
    const s = build();
    await seed(loaded);
    const w = watcher();
    await w.forceTick();
    reply = answer;
    await w.forceTick();
    reply = null;
    await w.forceTick();
    await w.stop();

    await s.forceTick();

    expect(await tasks().get(SHIP)).toMatchObject({ contractId: "C-1", tradeSymbol: "IRON_ORE" });
    expect(await events("universe_reset_task_dropped")).toEqual([]);
  });

  it("keeps a loaded task when the status call fails or times out", async () => {
    state.arm("live");
    const s = build();
    await seed(loaded);
    await watcher().forceTick();
    resetDate = NEW;
    const w = new UniverseResetWatcher({
      pool,
      clock,
      statusUrl: status.url,
      log: () => undefined,
      fetchImpl: () => Promise.reject(new DOMException("timed out", "TimeoutError")),
    });
    await w.forceTick();

    await s.forceTick();

    expect(await tasks().get(SHIP)).toMatchObject({ contractId: "C-1" });
  });

  it("fires once: after a restart the same date ends nothing", async () => {
    state.arm("live");
    await resetHappens();
    await build().forceTick();
    await seed(loaded);

    const w = watcher();
    await w.forceTick();
    await w.stop();
    await build().forceTick();

    expect(await tasks().get(SHIP)).toMatchObject({ contractId: "C-1" });
    expect(await events("universe_reset_dropped")).toHaveLength(1);
  });

  it("the first run drops old numbers but no task", async () => {
    state.arm("live");
    const s = build();
    await seed(loaded);
    await pool.query("INSERT INTO travel_observation (observed_at, distance, hours) VALUES ($1, 10, 1)", [new Date("2026-11-01T00:00:00Z")]);
    await watcher().forceTick();

    await s.forceTick();

    expect(await events("universe_reset_dropped")).toHaveLength(1);
    expect(await tasks().get(SHIP)).toMatchObject({ contractId: "C-1" });
  });

  it.each([
    ["answers", true],
    ["fails", false],
  ])("a game call under way when the reset is seen %s: nothing of it is written or counted", async (_, succeeds) => {
    state.arm("live");
    const s = build({
      getShips: () => Promise.resolve([{ ...reborn, nav: { ...reborn.nav, status: "IN_ORBIT" } }]),
      getSystemWaypoints: () =>
        Promise.resolve([
          { symbol: "X2-HQ", type: "PLANET", x: 0, y: 0, traits: [{ symbol: "MARKETPLACE" }] },
          { symbol: "X2-B", type: "MOON", x: 3, y: 4, traits: [{ symbol: "MARKETPLACE" }] },
        ]),
      getStoredMarket: (symbol) => Promise.resolve({ symbol, imports: [], exports: [], exchange: [{ symbol: "FUEL" }] }),
      navigate: async () => {
        await resetHappens();
        if (!succeeds) throw new Error("the game is gone");
        return {
          data: { nav: { route: { arrival: NOW.toISOString() }, flightMode: "CRUISE" }, fuel: { consumed: { amount: 5 } } },
        } as unknown as Awaited<ReturnType<GameClients["navigate"]>>;
      },
    });
    await seed({ ...scout, asteroidWaypoint: "X2-B" });

    await s.forceTick();

    expect(await tasks().get(SHIP)).toMatchObject({ phase: "SCOUT_TRAVEL", waitingUntil: null, failureCount: 0 });
    expect(await events("scout_navigate")).toEqual([]);
    expect(await events("mining_tick_error")).toEqual([]);
    const { rows } = await pool.query("SELECT 1 FROM flight_observation");
    expect(rows).toEqual([]);
  });

  it("leaves manual control and the pin as they are", async () => {
    state.arm("live");
    const s = build();
    await seed(mining);
    await pool.query("UPDATE ship_task SET manual = true, pinned_kind = 'mining'");
    await resetHappens();

    await s.forceTick();

    expect(await tasks().get(SHIP)).toMatchObject({ manual: true, pinnedKind: "mining", asteroidWaypoint: null });
  });

  /** A contract claimed in the new universe before the reset was seen (other services poll on their own minute). */
  describe("a contract whose task the drop ends", () => {
    const offered = (id: string) => ({
      id,
      accepted: true,
      fulfilled: false,
      deadlineToAccept: "2027-02-01T00:00:00Z",
      terms: { deadline: "2027-02-01T00:00:00Z", payment: { onAccepted: 1, onFulfilled: 1 }, deliver: [{ tradeSymbol: "IRON_ORE", destinationSymbol: "X1-DEST", unitsRequired: 30, unitsFulfilled: 0 }] },
    });
    const claimed = (contractId: string) => ({
      contractId,
      tradeSymbol: "IRON_ORE",
      destinationWaypoint: "X1-DEST",
      unitsRequired: 30,
      totalPayment: 9000,
      status: "assigned" as const,
      expectedProfit: 1000,
      cycleHours: 1,
      travelDistance: 10,
      procurementMarket: "X1-MARKET",
      operatorAccepted: false,
    });
    const contracts = () => new ContractRepo(pool, clock);
    const statusOf = async (id = "C-1") => (await contracts().get(id))?.status;
    /** agent-service's last reconcile, and what its copy then lists. */
    let reconciledAt: string | null;
    let copy: string[];
    const after = (ms: number) => new Date(NOW.getTime() + ms).toISOString();

    const dropped = async () => {
      reconciledAt = null;
      copy = ["C-1"];
      state.arm("live");
      state.pause();
      const s = build({
        getCopyStatus: () => Promise.resolve({ lastReconciledAt: reconciledAt }) as unknown as ReturnType<GameClients["getCopyStatus"]>,
        getContracts: () => Promise.resolve(copy.map(offered) as unknown as Awaited<ReturnType<GameClients["getContracts"]>>),
      });
      await contracts().record(claimed("C-1"));
      await seed(contract);
      await resetHappens();
      await s.forceTick();
      return s;
    };

    it.each<[string, string | null]>([
      ["none", null],
      ["one from before the reset", "2026-12-20T00:00:00Z"],
      ["one that may have begun before it", after(60_000)],
    ])("stays assigned on %s reconcile", async (_, at) => {
      const s = await dropped();
      reconciledAt = at;
      await s.forceTick();
      expect(await statusOf()).toBe("assigned");
    });

    it("is freed once a later copy lists it, once", async () => {
      const s = await dropped();
      reconciledAt = after(200_000);
      await s.forceTick();
      await s.forceTick();
      expect(await statusOf()).toBe("accepted");
      expect(await events("universe_reset_contract_freed")).toMatchObject([{ detail: { contractId: "C-1" } }]);
    });

    it("is ended where a later copy does not list it", async () => {
      const s = await dropped();
      reconciledAt = after(200_000);
      copy = [];
      await s.forceTick();
      expect(await statusOf()).not.toBe("assigned");
      expect(await events("universe_reset_contract_ended")).toMatchObject([{ detail: { contractId: "C-1" } }]);
    });

    const due = async () => (await pool.query<{ contracts_due: unknown[] }>("SELECT contracts_due FROM universe_reset")).rows[0].contracts_due;

    it("owes what was not delivered, and is looked at no more", async () => {
      const s = await dropped();
      reconciledAt = after(200_000);
      await s.forceTick();
      expect((await contracts().get("C-1"))?.unitsRequired).toBe(20);
      expect(await due()).toEqual([]);
    });

    it("waits for the open trade note of its purchase", async () => {
      const s = await dropped();
      await withTransaction(pool, (client) =>
        writeTradeNote(client, SHIP, {
          action: "buy",
          good: "IRON_ORE",
          units: 1,
          waypoint: "X2-HQ",
          heldBefore: 0,
          price: 1,
          contractId: "C-1",
          cycleId: null,
          more: false,
          // Sent after the reconcile below: the gate cannot settle it yet.
          sentAt: after(600_000),
        })
      );
      reconciledAt = after(200_000);
      await s.forceTick();
      expect(await statusOf()).toBe("assigned");
      expect(await due()).toHaveLength(1);
    });

    it("stays due over a second reset, which counts from its own sighting", async () => {
      const s = await dropped();
      clock.advance(300_000);
      await contracts().record(claimed("C-2"));
      await seed({ ...contract, contractId: "C-2" });
      resetDate = "2026-12-20T00:00:00Z";
      const w = watcher();
      await w.forceTick();
      await w.stop();
      copy = ["C-1", "C-2"];
      // Late enough for the first reset, not for the second.
      reconciledAt = after(200_000);
      await s.forceTick();
      await s.forceTick();
      expect(await due()).toHaveLength(2);
      expect(await statusOf()).toBe("assigned");
      reconciledAt = after(500_000);
      await s.forceTick();
      expect([await statusOf(), await statusOf("C-2")]).toEqual(["accepted", "accepted"]);
    });

    it("is left to a task that took it since, and no other assigned row is touched", async () => {
      const s = await dropped();
      await contracts().record(claimed("C-2"));
      await seed({ ...contract, waitingUntil: new Date(NOW.getTime() + 3_600_000) });
      reconciledAt = after(200_000);
      copy = ["C-1", "C-2"];
      await s.forceTick();
      expect(await statusOf()).toBe("assigned");
      expect(await statusOf("C-2")).toBe("assigned");
    });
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
