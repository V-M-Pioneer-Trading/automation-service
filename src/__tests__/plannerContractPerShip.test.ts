import type { Pool } from "pg";
import { ContractRepo, type ContractRecord } from "../contractRepo";
import { advanceContractTask, startContractTask } from "../contractTask";
import { createPool, migrate } from "../db";
import type { Contract, GameClients, ShipSnapshot, WaypointSummary } from "../gameClients";
import { KnobRepo } from "../knobs";
import { MarketIntelRepo } from "../marketIntelRepo";
import { ObservationRepo } from "../observations";
import { Planner } from "../planner";
import { ShipTaskRepo } from "../shipTaskRepo";
import { FakeClock } from "../testSupport/fakeClock";
import { fakeGameClients } from "../testSupport/fakeGameClients";
import { databaseUrl } from "../testSupport/databaseUrl";
import { fuelAtFive, resetDatabase } from "../testSupport/resetDatabase";
import { liveContracts } from "../testSupport/liveContracts";

// meta#321: a contract is scored from each ship's own position, not from the route of the ship that discovered it.
const NOW = new Date("2026-01-01T00:00:00Z");

const waypoint = (symbol: string, type: string, x: number, traits: string[] = []): WaypointSummary => ({
  symbol,
  type,
  x,
  y: 0,
  traits: traits.map((t) => ({ symbol: t })),
});

const shipAt = (symbol: string, at: string, fuel = 100): ShipSnapshot => ({
  symbol,
  nav: { systemSymbol: "X1", waypointSymbol: at, status: "DOCKED", route: { arrival: NOW.toISOString() } },
  cooldown: { expiration: null },
  fuel: { current: fuel, capacity: 100 },
  cargo: { units: 0, capacity: 10, inventory: [] },
});
const NEAR = shipAt("NEAR", "X1-HOME");
const FAR = shipAt("FAR", "X1-FAR");

describe("contracts scored per ship (meta#321)", () => {
  let pool: Pool;
  let contracts: ContractRepo;
  let planner: Planner;
  let calls: string[];

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDatabase(pool, { enableScouting: true });
    await fuelAtFive(pool);
    contracts = new ContractRepo(pool, new FakeClock(NOW));
    calls = [];
    const clients: GameClients = fakeGameClients({
      getContracts: () => Promise.resolve(liveContracts("C-1")),
      getStoredMarket: (symbol: string) => Promise.resolve({ symbol, exchange: [{ symbol: "FUEL" }] }),
      getStoredMarkets: () => Promise.resolve(["X1-HOME", "X1-BELT", "X1-MARKET", "X1-FAR", "X1-HALF", "X1-DEST"].map((symbol) => ({ symbol, exchange: [{ symbol: "FUEL" }] }))),
      getSystemWaypoints: () => {
        calls.push("getSystemWaypoints");
        return Promise.resolve([
          waypoint("X1-HOME", "PLANET", 0, ["MARKETPLACE"]),
          waypoint("X1-BELT", "ASTEROID_FIELD", 20),
          waypoint("X1-MARKET", "PLANET", 10, ["MARKETPLACE"]),
          waypoint("X1-FAR", "PLANET", 60, ["MARKETPLACE"]),
        ]);
      },
      getAgent: () => {
        calls.push("getAgent");
        return Promise.resolve({ credits: 1_000_000 });
      },
    });
    planner = new Planner(clients, new KnobRepo(pool), new ObservationRepo(pool, new FakeClock(NOW)), contracts, new MarketIntelRepo(pool, new FakeClock(NOW)), new ShipTaskRepo(pool, new FakeClock(NOW)));
  });

  // Discovered from X1-HOME: 10 to the market, 0 on to the delivery point (the same waypoint). Fuel prior is 5 credits per unit.
  const contract = (overrides: Partial<ContractRecord> = {}): ContractRecord => ({
    contractId: "C-1",
    tradeSymbol: "IRON_ORE",
    destinationWaypoint: "X1-MARKET",
    unitsRequired: 30,
    totalPayment: 100_000,
    status: "accepted",
    expectedProfit: 100,
    cycleHours: 1,
    travelDistance: 10,
    procurementMarket: "X1-MARKET",
    operatorAccepted: false,
    ...overrides,
  });
  const knob = (name: string, value: number) => pool.query("UPDATE knob SET value = $2 WHERE name = $1", [name, value]);
  const evaluate = async (ship: ShipSnapshot) => {
    const context = await planner.loadContext("X1", []);
    return planner.evaluateShip({ ship, task: null, taskContract: null, context, accepted: await contracts.listAccepted(), marketIntel: [], claimedMarkets: new Set(), now: NOW });
  };
  const contractOption = async (ship: ShipSnapshot) => (await evaluate(ship)).options.find((o) => o.kind === "contract");

  it("the near ship takes the contract; the far ship's contract score is not positive (mining is off, so that is below its own mining), so it does not", async () => {
    await contracts.record(contract());
    await knob("mine.taskWeight", 0); // with mining off, "below mining" is "not positive"
    await knob("scout.creditsPerRefresh", 0);
    const near = await planner.assignTarget({ ship: NEAR, now: NOW, fleet: [NEAR] });
    expect(near).toMatchObject({ kind: "contract", contract: { contractId: "C-1" } });
    expect(near.detail).toMatchObject({ contractTravelDistance: 10, contractExpectedProfit: 100 });
    // 50 units to the market instead of 10: 40 * 5 = 200 credits of fuel more than the frozen 100 of profit allows.
    expect((await planner.assignTarget({ ship: FAR, now: NOW, fleet: [FAR] })).kind).not.toBe("contract");
  });

  it("the assignment detail carries the ship's own distance and profit, not the discoverer's, for a far ship that still wins", async () => {
    await contracts.record(contract({ expectedProfit: 90_000 }));
    const far = await planner.assignTarget({ ship: FAR, now: NOW, fleet: [FAR] });
    expect(far).toMatchObject({ kind: "contract" });
    // 50 to the market instead of the frozen 10: 40 * 5 = 200 credits of fuel less.
    expect(far.detail).toMatchObject({ contractTravelDistance: 50, contractExpectedProfit: 89_800 });
  });

  it("evaluateShip: the contract option's credits per hour differs per ship", async () => {
    await contracts.record(contract({ expectedProfit: 90_000 }));
    const near = await contractOption(NEAR);
    const far = await contractOption(FAR);
    expect(near?.creditsPerHour).toBeGreaterThan(far?.creditsPerHour ?? Infinity);
  });
  it("a contract task's current score is from that ship's own position", async () => {
    const record = contract({ expectedProfit: 90_000, status: "assigned" });
    await contracts.record(record);
    const repo = new ShipTaskRepo(pool, new FakeClock(NOW));
    const current = async (ship: ShipSnapshot) => {
      const row = await repo.getOrCreate(ship.symbol);
      const context = await planner.loadContext("X1", []);
      const task = { ...row, taskKind: "contract" as const, contractId: "C-1" };
      return (planner.evaluateShip({ ship, task, taskContract: record, context, accepted: [], marketIntel: [], claimedMarkets: new Set(), now: NOW })).current;
    };
    const near = await current(NEAR);
    const far = await current(FAR);
    expect(near?.creditsPerHour).not.toBeNull();
    expect(near?.creditsPerHour).toBeGreaterThan(far?.creditsPerHour ?? Infinity);
  });

  it("a ship with an empty tank at a market still gets a contract score: the route is flown on the capacity", async () => {
    await contracts.record(contract({ expectedProfit: 90_000 }));
    const empty = await contractOption(shipAt("EMPTY", "X1-HOME", 0));
    expect(empty?.creditsPerHour).toEqual(expect.any(Number));
    expect(empty?.creditsPerHour).toBe((await contractOption(NEAR))?.creditsPerHour);
  });

  it("a ship with no route to the contract gets no option, and a null current score", async () => {
    const record = contract({ expectedProfit: 90_000 });
    await contracts.record(record);
    const lost = shipAt("LOST", "X1-NOWHERE");
    expect((await evaluate(lost)).options.find((o) => o.kind === "contract")).toBeUndefined();
    const row = await new ShipTaskRepo(pool, new FakeClock(NOW)).getOrCreate("LOST");
    const context = await planner.loadContext("X1", []);
    const { current } = planner.evaluateShip({
      ship: lost, task: { ...row, taskKind: "contract", contractId: "C-1" }, taskContract: record, context, accepted: [], marketIntel: [], claimedMarkets: new Set(), now: NOW,
    });
    expect(current).toMatchObject({ kind: "contract", target: "C-1", creditsPerHour: null });
  });

  it("a row recorded before travel_distance existed keeps its frozen score for every ship", async () => {
    await contracts.record(contract({ expectedProfit: 90_000, travelDistance: 0 }));
    const { rows } = await pool.query<{ value: number }>("SELECT value FROM knob WHERE name = 'contract.taskWeight'");
    const frozen = 90_000 * rows[0].value; // cycleHours 1: the frozen profit times the weight, whatever the ship
    expect((await contractOption(FAR))?.creditsPerHour).toBeCloseTo(frozen, 2);
    expect((await contractOption(NEAR))?.creditsPerHour).toBeCloseTo(frozen, 2);
  });

  it("the reserve floor is judged on the discovery route: a far ship still scores a contract whose frozen cost just clears the floor", async () => {
    // cost frozen = 100,000 - 100 = 99,900; the far ship's own cost would be 100,100, which would breach.
    const { rows } = await pool.query<{ value: number }>("SELECT value FROM knob WHERE name = 'credit.reserveFloor'");
    const credits = rows[0].value + 100_000;
    planner = new Planner(
      fakeGameClients({
        getContracts: () => Promise.resolve(liveContracts("C-1")),
        getStoredMarket: (symbol: string) => Promise.resolve({ symbol, exchange: [{ symbol: "FUEL" }] }),
        getStoredMarkets: () => Promise.resolve(["X1-HOME", "X1-BELT", "X1-MARKET", "X1-FAR", "X1-HALF", "X1-DEST"].map((symbol) => ({ symbol, exchange: [{ symbol: "FUEL" }] }))),
        getSystemWaypoints: () => Promise.resolve([waypoint("X1-HOME", "PLANET", 0, ["MARKETPLACE"]), waypoint("X1-MARKET", "PLANET", 10, ["MARKETPLACE"]), waypoint("X1-FAR", "PLANET", 60, ["MARKETPLACE"])]),
        getAgent: () => Promise.resolve({ credits }),
      }),
      new KnobRepo(pool),
      new ObservationRepo(pool, new FakeClock(NOW)),
      contracts,
      new MarketIntelRepo(pool, new FakeClock(NOW)),
      new ShipTaskRepo(pool, new FakeClock(NOW))
    );
    await contracts.record(contract({ operatorAccepted: true }));
    expect(await planner.assignTarget({ ship: FAR, now: NOW, fleet: [FAR] })).toMatchObject({ kind: "contract", contract: { contractId: "C-1" } });
  });

  it("scoring two ships calls the game exactly as often with an accepted contract as without", async () => {
    const callsFor = async () => {
      calls.length = 0;
      await planner.assignTarget({ ship: NEAR, now: NOW, fleet: [NEAR] });
      await planner.assignTarget({ ship: FAR, now: NOW, fleet: [FAR] });
      return [...calls];
    };
    const without = await callsFor();
    await contracts.record(contract());
    expect(await callsFor()).toEqual(without);
    expect(without.length).toBeGreaterThan(0);
  });
});

// meta#473: an accepted row outlives its contract (deadline, or the weekly reset), and must not be assigned then.
describe("an accepted contract that is gone is not assigned (meta#473)", () => {
  let pool: Pool;
  let planner: Planner;
  let offered: () => Promise<Contract[]>;

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDatabase(pool);
    await fuelAtFive(pool);
    const clock = new FakeClock(NOW);
    const contracts = new ContractRepo(pool, clock);
    offered = () => Promise.resolve([]);
    const clients: GameClients = fakeGameClients({
      getContracts: () => offered(),
      getStoredMarket: (symbol: string) => Promise.resolve({ symbol, exchange: [{ symbol: "FUEL" }] }),
      getStoredMarkets: () => Promise.resolve(["X1-HOME", "X1-BELT", "X1-MARKET", "X1-FAR", "X1-HALF", "X1-DEST"].map((symbol) => ({ symbol, exchange: [{ symbol: "FUEL" }] }))),
      getSystemWaypoints: () => Promise.resolve([waypoint("X1-HOME", "PLANET", 0, ["MARKETPLACE"]), waypoint("X1-BELT", "ASTEROID_FIELD", 20), waypoint("X1-MARKET", "PLANET", 10, ["MARKETPLACE"])]),
      getAgent: () => Promise.resolve({ credits: 1_000_000 }),
    });
    planner = new Planner(clients, new KnobRepo(pool), new ObservationRepo(pool, clock), contracts, new MarketIntelRepo(pool, clock), new ShipTaskRepo(pool, clock));
    await contracts.record({
      contractId: "C-1",
      tradeSymbol: "IRON_ORE",
      destinationWaypoint: "X1-MARKET",
      unitsRequired: 30,
      totalPayment: 100_000,
      status: "accepted",
      expectedProfit: 90_000,
      cycleHours: 1,
      travelDistance: 10,
      procurementMarket: "X1-MARKET",
      operatorAccepted: false,
    });
  });

  const stored = (msLeft: number): Contract => ({
    factionSymbol: "COSMIC",
    type: "PROCUREMENT",
    expiration: NOW.toISOString(),
    id: "C-1",
    accepted: true,
    fulfilled: false,
    terms: {
      deadline: new Date(NOW.getTime() + msLeft).toISOString(),
      payment: { onAccepted: 0, onFulfilled: 100_000 },
      deliver: [{ tradeSymbol: "IRON_ORE", destinationSymbol: "X1-MARKET", unitsRequired: 30, unitsFulfilled: 0 }],
    },
    deadlineToAccept: NOW.toISOString(),
  });
  const assign = () => planner.assignTarget({ ship: NEAR, now: NOW, fleet: [NEAR] });

  it.each([
    ["its deadline has passed", () => [stored(-1000)]],
    ["the stored copy no longer lists it (a row of an earlier universe)", () => []],
  ])("not when %s", async (_why, list) => {
    offered = () => Promise.resolve(list());
    expect((await assign()).kind).not.toBe("contract");
  });

  it("while it can still be delivered", async () => {
    offered = () => Promise.resolve([stored(3_600_000)]);
    expect(await assign()).toMatchObject({ kind: "contract", contract: { contractId: "C-1" } });
  });

  it("no contract when the stored contracts cannot be read, and the other work goes on", async () => {
    offered = () => Promise.reject(new Error("copy down"));
    expect((await assign()).kind).toBe("mine");
  });
});

// meta#490: the planner offers a contract exactly where the check before the purchase lets the ship buy, in every mode.
describe("planner and purchase check agree for every flight mode (meta#490)", () => {
  let pool: Pool;
  let contracts: ContractRepo;
  let planner: Planner;
  let clients: GameClients;
  let destination: number;
  let bought: number;

  const record: ContractRecord = {
    contractId: "C-1",
    tradeSymbol: "IRON_ORE",
    destinationWaypoint: "X1-DEST",
    unitsRequired: 10,
    totalPayment: 100_000,
    status: "accepted",
    expectedProfit: 90_000,
    cycleHours: 1,
    travelDistance: 60,
    procurementMarket: "X1-MARKET",
    operatorAccepted: false,
  };

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDatabase(pool);
    await fuelAtFive(pool);
    const clock = new FakeClock(NOW);
    contracts = new ContractRepo(pool, clock);
    destination = 60;
    bought = 0;
    clients = fakeGameClients({
      getContracts: () => Promise.resolve(liveContracts("C-1")),
      // Every waypoint sells FUEL, so a ship that flies stops also has its way out.
      getStoredMarket: (symbol: string) => Promise.resolve({ symbol, exchange: [{ symbol: "FUEL" }] }),
      getStoredMarkets: () => Promise.resolve(["X1-HOME", "X1-BELT", "X1-MARKET", "X1-FAR", "X1-HALF", "X1-DEST"].map((symbol) => ({ symbol, exchange: [{ symbol: "FUEL" }] }))),
      getSystemWaypoints: () =>
        Promise.resolve([
          waypoint("X1-MARKET", "PLANET", 0, ["MARKETPLACE"]),
          waypoint("X1-HALF", "PLANET", destination / 2, ["MARKETPLACE"]),
          waypoint("X1-DEST", "PLANET", destination, ["MARKETPLACE"]),
        ]),
      getAgent: () => Promise.resolve({ credits: 1_000_000 }),
      getFreshMarket: (symbol: string) => Promise.resolve({ symbol, tradeGoods: [{ symbol: "IRON_ORE", sellPrice: 1, purchasePrice: 10 }] }),
      purchase: () => {
        bought++;
        return Promise.resolve({ data: { transaction: { totalPrice: 100 } } });
      },
    });
    planner = new Planner(clients, new KnobRepo(pool), new ObservationRepo(pool, clock), contracts, new MarketIntelRepo(pool, clock), new ShipTaskRepo(pool, clock));
    await contracts.record(record);
  });

  const flying = (flightMode: string): ShipSnapshot => {
    const ship = shipAt("NEAR", "X1-MARKET");
    return { ...ship, nav: { ...ship.nav, flightMode } };
  };
  const offers = async (ship: ShipSnapshot) => (await planner.assignTarget({ ship, now: NOW, fleet: [ship] })).kind === "contract";
  const buys = async (ship: ShipSnapshot) => {
    const clock = new FakeClock(NOW);
    const idle = await new ShipTaskRepo(pool, clock).getOrCreate(ship.symbol);
    const task = { ...startContractTask(idle, record), phase: "CONTRACT_PURCHASE" as const };
    const result = await advanceContractTask({ task, ship, clients, clock, contract: record });
    expect(result?.giveBack === true).toBe(bought === 0);
    return bought === 1;
  };

  // A tank of 100, a refuel point half way. Only CRUISE flies stops; BURN burns twice the distance, DRIFT 1 a flight.
  it.each([
    ["CRUISE", 150, true],
    ["CRUISE", 90, true],
    ["BURN", 50, true],
    ["BURN", 60, false],
    ["DRIFT", 150, true],
    ["STEALTH", 90, true],
    ["STEALTH", 150, false],
  ])("%s, %i to the delivery point: offered and bought alike (%s)", async (mode, distance, can) => {
    destination = distance;
    expect(await offers(flying(mode))).toBe(can);
    expect(await buys(flying(mode))).toBe(can);
  });

  it.each(["BURN", "STEALTH", "DRIFT"])("discovery judges the route as in CRUISE: %s declines nothing for good", async (mode) => {
    destination = 150;
    const context = await planner.loadContext("X1", []);
    const offered: Contract = {
      ...liveContracts("C-2")[0],
      terms: {
        deadline: "2099-01-01T00:00:00Z",
        payment: { onAccepted: 0, onFulfilled: 100_000 },
        deliver: [{ tradeSymbol: "IRON_ORE", destinationSymbol: "X1-DEST", unitsRequired: 10, unitsFulfilled: 0 }],
      },
    };
    const markets = [{ symbol: "X1-MARKET", tradeGoods: [{ symbol: "IRON_ORE", sellPrice: 8, purchasePrice: 10 }] }];
    const evaluate = (flightMode: string) => planner.evaluateContract({ contract: offered, ship: flying(flightMode), context, markets });
    expect(evaluate(mode)).toMatchObject({ procurementMarket: "X1-MARKET", expectedProfit: evaluate("CRUISE").expectedProfit });
  });

  // meta#545: the same trip costs a BURN ship the distance once more in fuel, at the model's price.
  it("the expected profit of the same trip is lower in BURN by the extra fuel", async () => {
    destination = 40;
    const context = await planner.loadContext("X1", []);
    const worth = (flightMode: string) => {
      const { options } = planner.evaluateShip({ ship: flying(flightMode), task: null, taskContract: null, context, accepted: [record], marketIntel: [], claimedMarkets: new Set(), now: NOW });
      return options.find((o) => o.kind === "contract")?.creditsPerHour ?? NaN;
    };
    const hours = 40 / context.model.speedUnitsPerHour + context.model.transactOverheadHours;
    expect((worth("CRUISE") - worth("BURN")) * hours).toBeCloseTo(40 * context.model.fuelCreditsPerUnitDistance, 0);
    expect(worth("STEALTH")).toBe(worth("CRUISE"));
    expect(worth("DRIFT")).toBeGreaterThan(worth("CRUISE"));
  });

  it("a BURN ship does not mine a field more than half a tank away", async () => {
    destination = 60;
    const context = await planner.loadContext("X1", []);
    const field = waypoint("X1-BELT", "ASTEROID_FIELD", -60);
    const { options } = planner.evaluateShip({
      ship: flying("BURN"),
      task: null,
      taskContract: null,
      context: { ...context, waypoints: [...context.waypoints, field], routeWaypoints: [...context.routeWaypoints, { symbol: "X1-BELT", x: -60, y: 0, hasFuelStation: false }] },
      accepted: [],
      marketIntel: [],
      claimedMarkets: new Set(),
      now: NOW,
    });
    expect(options.map((o) => o.kind)).not.toContain("mining");
  });
});
