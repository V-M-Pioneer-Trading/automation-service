import { ConfirmedCycles } from "../confirmedCycles";
import type { Pool } from "pg";
import { AutopilotState } from "../autopilotState";
import { ContractRepo } from "../contractRepo";
import { createPool, migrate } from "../db";
import { EventLog } from "../eventLog";
import type { NavRoute, ShipSnapshot } from "../gameClients";
import { KnobRepo } from "../knobs";
import { MarketIntelRepo } from "../marketIntelRepo";
import { ObservationRepo } from "../observations";
import type { Planner } from "../planner";
import { FleetScheduler } from "../scheduler";
import { idleTask, ShipTaskRepo, type ShipTask } from "../shipTaskRepo";
import { travelTo } from "../taskFsm";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { fakeGameClients, type FakeClients } from "../testSupport/fakeGameClients";
import { makeFlakyPool } from "../testSupport/flakyPool";
import { resetDatabase } from "../testSupport/resetDatabase";

/** meta#392: one `flight_observation` row per flight, from the navigate answer the tick already gets. */

const SHIP = "MINING-1";
const NOW = new Date("2026-01-01T00:00:00Z");
const ARRIVAL = new Date("2026-01-01T00:30:00Z");

const route: NavRoute = {
  origin: { symbol: "X1-A", x: 0, y: 0 },
  destination: { symbol: "X1-B", x: 3, y: 4 },
  departureTime: NOW.toISOString(),
  arrival: ARRIVAL.toISOString(),
};

const ship = (overrides: Partial<ShipSnapshot> = {}): ShipSnapshot => ({
  symbol: SHIP,
  nav: { systemSymbol: "X1", waypointSymbol: "X1-A", status: "IN_ORBIT", route: { arrival: NOW.toISOString() } },
  cooldown: { expiration: null },
  fuel: { current: 100, capacity: 100 },
  cargo: { units: 0, capacity: 10, inventory: [] },
  frame: { symbol: "FRAME_DRONE" },
  engine: { symbol: "ENGINE_IMPULSE_DRIVE_I", speed: 3 },
  ...overrides,
});

const answer = { data: { nav: { ...ship().nav, status: "IN_TRANSIT" as const, flightMode: "CRUISE", route }, fuel: { consumed: { amount: 5 } } } };

describe("flight observations (meta#392)", () => {
  let pool: Pool;
  let clock: FakeClock;
  let state: AutopilotState;
  let calls: string[];
  let duringNavigate: () => void;
  let fleet: ShipSnapshot;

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
    state.arm("live");
    calls = [];
    duringNavigate = () => undefined;
    fleet = ship();
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  // The stored waypoints travel judges fuel over (meta#457): no game call, so not recorded.
  const getSystemWaypoints: FakeClients["getSystemWaypoints"] = () =>
    Promise.resolve([
      { symbol: "X1-A", type: "PLANET", x: 0, y: 0, traits: [] },
      { symbol: "X1-B", type: "PLANET", x: 3, y: 4, traits: [{ symbol: "MARKETPLACE" }] },
    ]);
  const getStoredMarket = () => Promise.resolve({ symbol: "X1-B", exchange: [{ symbol: "FUEL" }] });

  // Every call is recorded; an unstubbed one rejects.
  const clients = (): FakeClients =>
    fakeGameClients({
      getSystemWaypoints,
      getStoredMarket,
      getShips: () => {
        calls.push("getShips");
        return Promise.resolve([fleet]);
      },
      navigate: (shipSymbol: string, waypoint: string) => {
        calls.push(`navigate ${shipSymbol} ${waypoint}`);
        duringNavigate();
        return Promise.resolve(answer);
      },
    });

  const tasks = () => new ShipTaskRepo(pool, clock);
  const flying = async (kind: "mining" | "scout") => {
    const task = await tasks().getOrCreate(SHIP);
    await tasks().save({
      ...task,
      taskKind: kind,
      phase: kind === "mining" ? "TRAVEL_TO_ASTEROID" : "SCOUT_TRAVEL",
      asteroidWaypoint: "X1-B",
      marketWaypoint: kind === "scout" ? "X1-B" : null,
    });
  };
  const tick = async (opts: { observations?: ObservationRepo; events?: EventLog } = {}) => {
    const s = new FleetScheduler({ confirmed: new ConfirmedCycles(),
      state,
      tasks: tasks(),
      events: opts.events ?? new EventLog(pool, clock),
      clients: clients(),
      clock,
      planner: {} as Planner,
      knobs: new KnobRepo(pool),
      contracts: new ContractRepo(pool, clock),
      marketIntel: new MarketIntelRepo(pool, clock),
      observations: opts.observations ?? new ObservationRepo(pool, clock),
      pool,
      intervalMs: 100_000,
      replanIntervalMs: 300_000,
    });
    s.start();
    await s.forceTick();
    await s.stop(); // releases the dispatch lock, or the next tick's scheduler only stands by
  };
  const rows = async () =>
    (
      await pool.query<Record<string, unknown>>(
        `SELECT observed_at, ship_symbol, frame_symbol, engine_symbol, flight_mode, origin_waypoint,
                destination_waypoint, distance, fuel_consumed, hours FROM flight_observation ORDER BY id`
      )
    ).rows;
  const eventTypes = async () => (await new EventLog(pool, clock).list(100)).map((e) => e.type);
  const task = async (): Promise<ShipTask> => (await tasks().get(SHIP)) ?? idleTask({ shipSymbol: "none" } as ShipTask);

  it.each(["mining", "scout"] as const)("a %s ship's navigate writes one row, with no added game call", async (kind) => {
    await flying(kind);

    await tick();

    expect(calls).toEqual(["getShips", `navigate ${SHIP} X1-B`]);
    expect(await rows()).toEqual([
      {
        observed_at: NOW,
        ship_symbol: SHIP,
        frame_symbol: "FRAME_DRONE",
        engine_symbol: "ENGINE_IMPULSE_DRIVE_I",
        flight_mode: "CRUISE",
        origin_waypoint: "X1-A",
        destination_waypoint: "X1-B",
        distance: 5,
        fuel_consumed: 5,
        hours: 0.5,
      },
    ]);
  });

  it("writes nothing on a wait, a resumed flight or a ship flying elsewhere", async () => {
    await flying("mining");
    await tasks().save({ ...(await task()), waitingUntil: ARRIVAL });
    await tick(); // waiting
    await tasks().save({ ...(await task()), waitingUntil: null });
    fleet = ship({ nav: { ...ship().nav, waypointSymbol: "X1-B", status: "IN_TRANSIT", route } });
    await tick(); // resumed
    await tasks().save({ ...(await task()), waitingUntil: null, phase: "TRAVEL_TO_ASTEROID" });
    fleet = ship({ nav: { ...ship().nav, waypointSymbol: "X1-C", status: "IN_TRANSIT", route } });
    await tick(); // flying elsewhere

    expect(calls).toEqual(["getShips", "getShips", "getShips"]); // every tick walked the fleet, none flew
    expect(await eventTypes()).toEqual(["mining_travel_resumed"]);
    expect(await rows()).toEqual([]);
  });

  it.each([
    ["an abort", () => { state.abort(); }],
    ["a switch to shadow", () => { state.arm("shadow"); }],
  ])("still writes the row when %s lands while navigate is in flight", async (_name, interrupt) => {
    await flying("mining");
    duringNavigate = interrupt;

    await tick();

    expect(await rows()).toHaveLength(1);
    expect(await eventTypes()).toContain("mining_discarded_after_abort");
  });

  describe("a failed write does not fail the flight", () => {
    const broken = () =>
      new ObservationRepo(makeFlakyPool(pool, (sql) => sql.includes("INSERT INTO flight_observation")), clock);
    beforeEach(() => jest.spyOn(console, "error").mockImplementation(() => undefined));

    it("saves the task and logs observation_write_error", async () => {
      await flying("mining");

      await tick({ observations: broken() });

      expect((await task()).waitingUntil).toEqual(ARRIVAL);
      expect(await eventTypes()).toEqual(expect.arrayContaining(["observation_write_error", "mining_navigate"]));
      expect(await eventTypes()).not.toContain("mining_tick_error");
    });

    it("also when the error event cannot be appended either", async () => {
      await flying("mining");
      const events = new EventLog(pool, clock);
      const append = events.append.bind(events);
      jest
        .spyOn(events, "append")
        .mockImplementation((type, detail) =>
          type === "observation_write_error" ? Promise.reject(new Error("down")) : append(type, detail)
        );

      await tick({ observations: broken(), events });

      expect((await task()).waitingUntil).toEqual(ARRIVAL);
      expect((await task()).failureCount).toBe(0);
      expect(await eventTypes()).toContain("mining_navigate");
      expect(await eventTypes()).not.toContain("mining_tick_error");
    });
  });

  describe("what the answer or the copy lacks is stored empty", () => {
    const flightOf = async (snapshot: ShipSnapshot, data: unknown) => {
      const result = await travelTo(
        {
          task: { ...idleTask({ shipSymbol: SHIP } as ShipTask), taskKind: "scout", phase: "SCOUT_TRAVEL" },
          ship: snapshot,
          clients: fakeGameClients({ getSystemWaypoints, getStoredMarket, navigate: () => Promise.resolve({ data }) as ReturnType<FakeClients["navigate"]> }),
          clock,
        },
        "X1-B",
        "SCOUT_REFRESH",
        "scout"
      );
      return result?.flight;
    };
    const bare = ship({ frame: undefined, engine: { symbol: "" } });
    const bareData = { nav: { route: { arrival: ARRIVAL.toISOString() } } };

    it("a bare answer and copy: nulls, the ship's waypoint as origin, no throw", async () => {
      expect(await flightOf(bare, bareData)).toEqual({
        shipSymbol: SHIP,
        frameSymbol: null,
        engineSymbol: null,
        flightMode: null,
        originWaypoint: "X1-A",
        destinationWaypoint: "X1-B",
        distance: null,
        fuelConsumed: null,
        hours: null,
      });
    });

    it("a ship with no tank burns 0", async () => {
      expect((await flightOf(ship({ fuel: { current: 0, capacity: 0 } }), bareData))?.fuelConsumed).toBe(0);
    });

    it("keeps a distance of 0, and drops a negative fuel or flight time", async () => {
      const here = { symbol: "X1-B", x: 1, y: 1 };
      const flight = await flightOf(ship(), {
        nav: {
          flightMode: "",
          route: { origin: here, destination: here, departureTime: ARRIVAL.toISOString(), arrival: NOW.toISOString() },
        },
        fuel: { consumed: { amount: -1 } },
      });
      expect(flight).toMatchObject({ distance: 0, fuelConsumed: null, hours: null, flightMode: null });
    });
  });
});

describe("fuel per distance (meta#393)", () => {
  let pool: Pool;
  const repo = () => new ObservationRepo(pool, new FakeClock(NOW));

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDatabase(pool);
  });

  const flew = (shipSymbol: string, flightMode: string, distance: number | null, fuelConsumed: number | null) =>
    repo().recordFlight({
      shipSymbol,
      frameSymbol: null,
      engineSymbol: null,
      flightMode,
      originWaypoint: "X1-A",
      destinationWaypoint: "X1-B",
      distance,
      fuelConsumed,
      hours: 1,
    });

  it("is this ship's own, over its flights in this flight mode", async () => {
    await flew(SHIP, "CRUISE", 10, 10);
    await flew(SHIP, "CRUISE", 30, 70);
    await flew(SHIP, "BURN", 10, 20);
    await flew("OTHER-1", "CRUISE", 10, 90);
    expect(await repo().fuelPerDistance(SHIP, "CRUISE")).toEqual({ rate: 2, source: "ship" });
  });

  it("is every ship's in that mode when this one has no flight in it", async () => {
    await flew(SHIP, "BURN", 10, 20);
    await flew("OTHER-1", "CRUISE", 10, 30);
    expect(await repo().fuelPerDistance(SHIP, "CRUISE")).toEqual({ rate: 3, source: "mode" });
  });

  it("leaves out rows that burnt nothing or have no distance", async () => {
    await flew("PROBE-1", "CRUISE", 500, 0);
    await flew(SHIP, "CRUISE", null, 40);
    await flew(SHIP, "CRUISE", 40, null);
    await flew("OTHER-1", "CRUISE", 10, 20);
    expect(await repo().fuelPerDistance(SHIP, "CRUISE")).toEqual({ rate: 2, source: "mode" });
  });

  it("counts a hop by its rounded distance, at least 1, so a short one teaches no rate below 1", async () => {
    await flew(SHIP, "CRUISE", 1.41, 1);
    await flew(SHIP, "CRUISE", 0, 1);
    expect(await repo().fuelPerDistance(SHIP, "CRUISE")).toEqual({ rate: 1, source: "ship" });
  });

  it.each(["CRUISE", undefined])("is 1, assumed, with nothing to go on (mode %s)", async (mode) => {
    await flew(SHIP, "BURN", 10, 20);
    expect(await repo().fuelPerDistance(SHIP, mode)).toEqual({ rate: 1, source: "assumed" });
  });
});
