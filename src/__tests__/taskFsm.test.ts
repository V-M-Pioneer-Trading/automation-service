import type { Clock } from "../clock";
import type { ContractRecord } from "../contractRepo";
import { advanceContractTask, startContractTask } from "../contractTask";
import { CopyNotFilledError, type Contract, type ShipSnapshot } from "../gameClients";
import { advanceMiningTask, type MiningContext, startMiningTask } from "../miningTask";
import { advanceScoutTask, startScoutTask } from "../scoutTask";
import type { ShipTask } from "../shipTaskRepo";
import type { TaskContext } from "../taskFsm";
import { refuelIfNeeded, resolveWaitIfElapsed } from "../taskFsm";
import { fakeGameClients } from "../testSupport/fakeGameClients";

/**
 * The task state machines, driven directly. They take a ship and a task and
 * return the next task, with no database in between, so the edge cases that
 * are awkward to reach through the full HTTP loop can be pinned here in
 * milliseconds.
 */

const NOW = new Date("2026-01-01T00:00:00Z");
const clock: Clock = { now: () => NOW };

const task = (overrides: Partial<ShipTask> = {}): ShipTask => ({
  shipSymbol: "SHIP-1",
  taskKind: "mining",
  phase: "TRAVEL_TO_ASTEROID",
  waitingUntil: null,
  survey: null,
  tradeSymbol: null,
  marketWaypoint: null,
  asteroidWaypoint: "X1-BELT",
  failureCount: 0,
  unrelatedFailureCount: 0,
  contractId: null,
  destinationWaypoint: null,
  unitsDelivered: 0,
  cycleStartedAt: null,
  cycleRevenue: 0,
  cycleTravelDistance: 0,
  cycleUnitsExtracted: 0,
  updatedAt: NOW,
  manual: false,
  pinnedKind: null,
  cycleId: null,
  cycleBeganAt: null,
  ...overrides,
});

const ship = (overrides: Partial<ShipSnapshot> = {}): ShipSnapshot => ({
  symbol: "SHIP-1",
  nav: { systemSymbol: "X1", waypointSymbol: "X1-MARKET", status: "DOCKED", route: { arrival: NOW.toISOString() } },
  cooldown: { expiration: null },
  fuel: { current: 100, capacity: 100 },
  cargo: { units: 0, capacity: 10, inventory: [] },
  ...overrides,
});

const ctx = (overrides: Partial<MiningContext>): MiningContext => ({
  task: task(),
  ship: ship(),
  clients: fakeGameClients({}),
  sellModel: () => Promise.reject(new Error("not selecting")),
  clock,
  ...overrides,
});

/** The stored row of a market that sells FUEL (meta#394). */
const getStoredMarket = () => Promise.resolve({ symbol: "X1-MARKET", exchange: [{ symbol: "FUEL" }], tradeGoods: [{ symbol: "IRON_ORE", sellPrice: 10, purchasePrice: 10 }] });
const getStoredMarkets = async () => [await getStoredMarket()];

const contract: ContractRecord = {
  contractId: "C-1",
  tradeSymbol: "IRON_ORE",
  destinationWaypoint: "X1-DEST",
  unitsRequired: 10,
  totalPayment: 20_000,
  status: "assigned",
  expectedProfit: 15_000,
  cycleHours: 1,
  travelDistance: 30,
  procurementMarket: "X1-MARKET", operatorAccepted: false,
};

describe("waits", () => {
  it("does nothing while a wait is pending, and moves to the phase the wait unlocks once it elapses", () => {
    const pending = resolveWaitIfElapsed(ctx({ task: task({ waitingUntil: new Date(NOW.getTime() + 1) }) }), "mining");
    expect(pending).toBeNull();

    const elapsed = resolveWaitIfElapsed(
      ctx({ task: task({ phase: "CONTRACT_TRAVEL_TO_DESTINATION", waitingUntil: NOW }) }),
      "contract"
    );
    expect(elapsed).toMatchObject({ event: "contract_wait_resolved", task: { phase: "CONTRACT_DELIVER", waitingUntil: null } });
  });

  it("re-dispatches the same phase after a cooldown that unlocks nothing new", () => {
    const result = resolveWaitIfElapsed(ctx({ task: task({ phase: "EXTRACT", waitingUntil: NOW }) }), "mining");
    expect(result?.task.phase).toBe("EXTRACT");
  });

  it("is a no-op for a task that isn't waiting", () => {
    expect(resolveWaitIfElapsed(ctx({}), "mining")).toBeUndefined();
  });
});

describe("refuelling", () => {
  it("measures fuel cost from the purchase itself, so no assumption about the tank at cycle start is needed", async () => {
    const refuel = jest.fn().mockResolvedValue({ data: { transaction: { units: 40, totalPrice: 320 } } });
    const result = await refuelIfNeeded(ctx({ ship: ship({ fuel: { current: 60, capacity: 100 } }), clients: fakeGameClients({ getStoredMarket, refuel }) }), "mining");
    expect(refuel).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ event: "mining_refuel", observations: { refuel: { distance: 40, fuelCredits: 320 } } });
  });

  it("still refuels, just without learning anything, when the response carries no transaction", async () => {
    const refuel = jest.fn().mockResolvedValue({ data: {} });
    const result = await refuelIfNeeded(ctx({ ship: ship({ fuel: { current: 60, capacity: 100 } }), clients: fakeGameClients({ getStoredMarket, refuel }) }), "scout");
    expect(result?.event).toBe("scout_refuel");
    expect(result?.observations).toBeUndefined();
  });

  it("is skipped on a full tank", async () => {
    expect(await refuelIfNeeded(ctx({}), "mining")).toBeNull();
  });
});

describe("contract purchase", () => {
  /** The market at 0, the delivery point 60 away: in range of a tank of 100 in CRUISE, not in BURN (120). */
  const getSystemWaypoints = (x = 60) => () =>
    Promise.resolve([
      { symbol: "X1-MARKET", type: "PLANET", x: 0, y: 0, traits: [{ symbol: "MARKETPLACE" }] },
      { symbol: "X1-DEST", type: "PLANET", x, y: 0, traits: [] },
    ]);
  const clientsWith = (stubs: Parameters<typeof fakeGameClients>[0]) => fakeGameClients({ getSystemWaypoints: getSystemWaypoints(), getStoredMarkets, getFreshMarket: getStoredMarket, ...stubs });
  // The stored copy as the game shows it: nothing done by hand. A default stub, because an unstubbed read rejects and
  // the purchase would silently take the "copy unreadable, buy as today" path (meta#353).
  const gameContract = (overrides: Partial<Contract> = {}, delivered = 0): Contract => ({
    id: "C-1",
    factionSymbol: "COSMIC",
    type: "PROCUREMENT",
    terms: {
      deadline: "2026-06-01T00:00:00Z",
      payment: { onAccepted: 1000, onFulfilled: 19000 },
      deliver: [{ tradeSymbol: "IRON_ORE", destinationSymbol: "X1-DEST", unitsRequired: 10, unitsFulfilled: delivered }],
    },
    accepted: true,
    fulfilled: false,
    expiration: "2026-06-01T00:00:00Z",
    deadlineToAccept: "2026-06-01T00:00:00Z",
    ...overrides,
  });
  const purchaseCtx = (overrides: Partial<TaskContext>) =>
    ctx({
      task: task({ taskKind: "contract", phase: "CONTRACT_PURCHASE", contractId: "C-1", asteroidWaypoint: null }),
      clients: clientsWith({ getContracts: jest.fn().mockResolvedValue([gameContract()]) }),
      ...overrides,
    });

  it("tops the tank up at the procurement market before buying, so the delivery leg can't strand the ship", async () => {
    const refuel = jest.fn().mockResolvedValue({ data: {} });
    const purchase = jest.fn();
    const result = await advanceContractTask({
      ...purchaseCtx({ ship: ship({ fuel: { current: 30, capacity: 100 } }), clients: clientsWith({ getStoredMarket, refuel, purchase }) }),
      contract,
    });
    expect(result?.event).toBe("contract_refuel");
    expect(purchase).not.toHaveBeenCalled();
  });

  it("buys only what the hold has room for, counting only the contract's own good toward what's owed", async () => {
    const purchase = jest.fn().mockResolvedValue({ data: { transaction: { totalPrice: 500 } } });
    // 10 owed, 2 already held, 3 units of something unrelated taking up room:
    // 8 still owed, 5 units of room. Pre-fix the unrelated cargo was assumed
    // to be contract goods, so the ship bought 5 and thought it owed 5 fewer.
    const result = await advanceContractTask({
      ...purchaseCtx({
        ship: ship({
          cargo: { units: 5, capacity: 10, inventory: [{ symbol: "IRON_ORE", units: 2 }, { symbol: "OTHER", units: 3 }] },
        }),
        clients: clientsWith({ purchase }),
      }),
      contract,
    });
    expect(purchase).toHaveBeenCalledWith("SHIP-1", "IRON_ORE", 5, { price: 10, more: false });
    expect(result).toMatchObject({ event: "contract_purchase", task: { phase: "CONTRACT_TRAVEL_TO_DESTINATION" } });
  });

  describe("a contract settled by hand before the purchase (meta#353)", () => {
    const withCopy = (getContracts: jest.Mock, purchase: jest.Mock) => ({
      ...purchaseCtx({ clients: clientsWith({ getContracts, purchase }) }),
      contract,
    });
    const bought = () => jest.fn().mockResolvedValue({ data: { transaction: { totalPrice: 500 } } });

    it("reads the stored copy once and buys when nothing was done by hand", async () => {
      const getContracts = jest.fn().mockResolvedValue([gameContract()]);
      const purchase = bought();
      const result = await advanceContractTask(withCopy(getContracts, purchase));
      expect(getContracts).toHaveBeenCalledTimes(1);
      expect(purchase).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ event: "contract_purchase" });
      expect(result?.handWork).toBeUndefined();
    });

    it.each([
      ["fulfilled", gameContract({ fulfilled: true }, 10), { kind: "fulfilled" }],
      ["delivered", gameContract({}, 10), { kind: "delivered" }],
      ["partly delivered", gameContract({}, 5), { kind: "partlyDelivered", unitsRequired: 5 }],
    ])("buys nothing and hands the outcome to the scheduler when the copy shows it %s", async (_name, game, outcome) => {
      const purchase = bought();
      const result = await advanceContractTask(withCopy(jest.fn().mockResolvedValue([game]), purchase));
      expect(purchase).not.toHaveBeenCalled();
      expect(result).toMatchObject({ event: "contract_hand_work", handWork: outcome, task: { phase: "CONTRACT_PURCHASE" } });
    });

    it("buys as today when the copy cannot be read", async () => {
      const purchase = bought();
      const unread = jest.fn().mockRejectedValue(new CopyNotFilledError("503", "unavailable", "GET /copy/contracts: 503", { status: 503 }));
      const result = await advanceContractTask(withCopy(unread, purchase));
      expect(purchase).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ event: "contract_purchase" });
    });

    it("buys as today when the copy does not list the contract", async () => {
      const purchase = bought();
      const result = await advanceContractTask(withCopy(jest.fn().mockResolvedValue([gameContract({ id: "C-2" })]), purchase));
      expect(purchase).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ event: "contract_purchase" });
    });

    it("reads no copy on a dock tick, a refuel tick, or when the purchase is skipped", async () => {
      const getContracts = jest.fn().mockResolvedValue([gameContract()]);
      const dock = jest.fn().mockResolvedValue({ data: {} });
      const refuel = jest.fn().mockResolvedValue({ data: {} });
      const orbit = ship({ nav: { systemSymbol: "X1", waypointSymbol: "X1-MARKET", status: "IN_ORBIT", route: { arrival: NOW.toISOString() } } });
      const docking = await advanceContractTask({ ...purchaseCtx({ ship: orbit, clients: clientsWith({ getContracts, dock }) }), contract });
      expect(docking?.event).toBe("contract_dock");
      const refuelling = await advanceContractTask({
        ...purchaseCtx({ ship: ship({ fuel: { current: 30, capacity: 100 } }), clients: clientsWith({ getStoredMarket, getContracts, refuel }) }),
        contract,
      });
      expect(refuelling?.event).toBe("contract_refuel");
      const full = ship({ cargo: { units: 10, capacity: 10, inventory: [{ symbol: "IRON_ORE", units: 10 }] } });
      const skipped = await advanceContractTask({ ...purchaseCtx({ ship: full, clients: clientsWith({ getContracts }) }), contract });
      expect(skipped?.event).toBe("contract_purchase_skipped");
      expect(getContracts).not.toHaveBeenCalled();
    });
  });

  describe("a delivery the ship cannot fly to, even on a full tank (meta#490)", () => {
    const burning = (overrides: Partial<ShipSnapshot> = {}) =>
      ship({ nav: { systemSymbol: "X1", waypointSymbol: "X1-MARKET", status: "DOCKED", flightMode: "BURN", route: { arrival: NOW.toISOString() } }, ...overrides });
    const bought = () => jest.fn().mockResolvedValue({ data: { transaction: { totalPrice: 500 } } });
    const attempt = (by: ShipSnapshot, x: number, purchase: jest.Mock) =>
      advanceContractTask({
        ...purchaseCtx({
          ship: by,
          clients: clientsWith({ getSystemWaypoints: getSystemWaypoints(x), getStoredMarket, getContracts: jest.fn().mockResolvedValue([gameContract()]), purchase }),
        }),
        contract,
      });

    it.each([
      ["BURN burns twice the distance", burning(), 60],
      ["CRUISE, further than a tank", ship(), 101],
    ])("buys nothing and gives the contract back: %s", async (_why, by, x) => {
      const purchase = bought();
      const result = await attempt(by, x, purchase);
      expect(purchase).not.toHaveBeenCalled();
      expect(result).toMatchObject({ event: "delivery_out_of_range", giveBack: true, detail: { contractId: "C-1", destination: "X1-DEST" } });
    });

    // meta#545: with the way out, the market and its FUEL again, inside the tank too.
    it("buys in BURN when the delivery is within the tank at the BURN rate", async () => {
      const purchase = bought();
      expect(await attempt(burning(), 25, purchase)).toMatchObject({ event: "contract_purchase" });
      expect(purchase).toHaveBeenCalledTimes(1);
    });

    it("keeps goods already aboard and the contract: nothing more is bought and the delivery step goes on", async () => {
      const purchase = bought();
      const loaded = burning({ cargo: { units: 4, capacity: 10, inventory: [{ symbol: "IRON_ORE", units: 4 }] } });
      const result = await attempt(loaded, 60, purchase);
      expect(purchase).not.toHaveBeenCalled();
      expect(result).toMatchObject({ event: "contract_purchase_skipped", task: { phase: "CONTRACT_TRAVEL_TO_DESTINATION" } });
      expect(result?.giveBack).toBeUndefined();
    });
  });

  it("skips the purchase when the hold already carries everything owed", async () => {
    const result = await advanceContractTask({
      ...purchaseCtx({ ship: ship({ cargo: { units: 10, capacity: 10, inventory: [{ symbol: "IRON_ORE", units: 10 }] } }) }),
      contract,
    });
    expect(result).toMatchObject({ event: "contract_purchase_skipped", task: { phase: "CONTRACT_TRAVEL_TO_DESTINATION" } });
  });
});

describe("scout refresh", () => {
  it("refuels at the market, then reads it in person and hands the ship back idle with the refresh on record", async () => {
    const scoutCtx = ctx({
      task: task({ taskKind: "scout", phase: "SCOUT_REFRESH", asteroidWaypoint: "X1-MARKET" }),
      ship: ship({ fuel: { current: 50, capacity: 100 } }),
      clients: fakeGameClients({
        getStoredMarket,
        refuel: jest.fn().mockResolvedValue({ data: {} }),
        getFreshMarket: jest.fn().mockResolvedValue({ symbol: "X1-MARKET", tradeGoods: [{ symbol: "FUEL", sellPrice: 1, purchasePrice: 2 }] }),
      }),
    });
    const refuel = await advanceScoutTask(scoutCtx);
    expect(refuel?.event).toBe("scout_refuel");

    const refresh = await advanceScoutTask({ ...scoutCtx, ship: ship() });
    expect(refresh).toMatchObject({
      event: "scout_market_refresh",
      observations: { marketsRefreshed: ["X1-MARKET"] },
      task: { taskKind: "mining", asteroidWaypoint: null, contractId: null },
    });
  });
});

describe("mining", () => {
  it("refuses to advance a task whose phase belongs to another kind, so the failure is counted instead of silently stalling", async () => {
    await expect(advanceMiningTask(ctx({ task: task({ phase: "SCOUT_TRAVEL" }) }))).rejects.toThrow(/cannot advance/);
  });

  it("records the market it read while docked as refreshed, alongside the sell", async () => {
    const sell = jest.fn().mockResolvedValue({ data: { transaction: { totalPrice: 90 } } });
    const result = await advanceMiningTask(
      ctx({
        task: task({ phase: "SELL", marketWaypoint: "X1-MARKET", tradeSymbol: "IRON_ORE" }),
        ship: ship({ cargo: { units: 3, capacity: 10, inventory: [{ symbol: "IRON_ORE", units: 3 }] } }),
        clients: fakeGameClients({
          getStoredMarket,
          getFreshMarket: jest.fn().mockResolvedValue({ symbol: "X1-MARKET", tradeGoods: [{ symbol: "IRON_ORE", sellPrice: 30, purchasePrice: 40 }] }),
          sell,
        }),
      })
    );
    expect(sell).toHaveBeenCalledWith("SHIP-1", "IRON_ORE", 3, { price: 30, more: false });
    expect(result).toMatchObject({
      event: "mining_sell",
      task: { cycleRevenue: 90 },
      observations: { marketsRefreshed: ["X1-MARKET"] },
    });
  });
});

/**
 * How a task of each kind *begins*, pinned beside how it proceeds.
 *
 * These shapes used to be written inline in `FleetScheduler.assignTarget`, so
 * the scheduler was the author of column meanings the FSMs interpret —
 * `tradeSymbol` is the deliverable for a contract and the extracted good for
 * mining, `asteroidWaypoint` is a market for a scout. What each kind means is
 * now decided in one module per kind, and asserted here.
 */
describe("how each task kind starts", () => {
  // A finished cycle's leftovers: whatever a new assignment is built on top of
  // has to clear these, or the observation written at the end of the next cycle
  // counts the previous one's takings (see idleTask).
  const finished = task({
    taskKind: "contract",
    phase: "CONTRACT_FULFILL",
    tradeSymbol: "COPPER_ORE",
    marketWaypoint: "X1-OLD-MARKET",
    contractId: "C-OLD",
    destinationWaypoint: "X1-OLD-DEST",
    unitsDelivered: 7,
    failureCount: 3,
    unrelatedFailureCount: 9,
    cycleRevenue: 5000,
    cycleTravelDistance: 40,
    cycleUnitsExtracted: 12,
    cycleStartedAt: new Date("2025-12-31T00:00:00Z"),
    survey: { signature: "SIG", symbol: "X1-OLD", deposits: [], expiration: "", size: "MODERATE" },
  });

  /**
   * Every column, not a subset. `toMatchObject` ignores extras, which is how a
   * `waitingUntil` or a stray `marketWaypoint` on a fresh assignment slips
   * through — a task that starts already waiting never dispatches anything.
   */
  const opening = (overrides: Partial<ShipTask>): ShipTask => ({
    shipSymbol: finished.shipSymbol,
    taskKind: "mining",
    phase: "TRAVEL_TO_ASTEROID",
    waitingUntil: null,
    survey: null,
    tradeSymbol: null,
    marketWaypoint: null,
    asteroidWaypoint: null,
    failureCount: 0,
    unrelatedFailureCount: 0,
    contractId: null,
    destinationWaypoint: null,
    unitsDelivered: 0,
    cycleStartedAt: null,
    cycleRevenue: 0,
    cycleTravelDistance: 0,
    cycleUnitsExtracted: 0,
    updatedAt: finished.updatedAt,
    manual: finished.manual,
    pinnedKind: finished.pinnedKind,
    cycleId: null,
    cycleBeganAt: null,
    ...overrides,
  });

  it("mining: the field to work, and nothing carried over", () => {
    // tradeSymbol cleared: for mining it is what the ship has extracted, and it
    // has extracted nothing yet - which is also what makes it usable as
    // "is cargo at stake?".
    expect(startMiningTask(finished, "X1-BELT")).toEqual(opening({ asteroidWaypoint: "X1-BELT" }));
  });

  it("scout: the market to refresh, in the column every kind uses for its target", () => {
    expect(startScoutTask(finished, "X1-MARKET-2")).toEqual(
      opening({ taskKind: "scout", phase: "SCOUT_TRAVEL", asteroidWaypoint: "X1-MARKET-2" })
    );
  });

  it("contract: four columns meaning something other than they do for mining", () => {
    expect(startContractTask(finished, contract)).toEqual(
      opening({
        taskKind: "contract",
        phase: "CONTRACT_TRAVEL_TO_MARKET",
        // The deliverable, set before anything is bought (meta#27) - which is
        // why contractCargoAtStake reads the phase and not this.
        tradeSymbol: "IRON_ORE",
        // Where to buy, not where to sell.
        marketWaypoint: "X1-MARKET",
        destinationWaypoint: "X1-DEST",
        contractId: "C-1",
      })
    );
  });
});

/**
 * Starting states a manual hand-back can leave (meta#191): the operator docks or flies a ship, then gives it back, and
 * the planner assigns a task from wherever it sits. Neither the planner nor `stepShip` looks at the nav status.
 */
describe("a task given to a ship that is not in the usual state", () => {
  it("mining: a ship docked at the field orbits before it surveys (the game refuses extraction unless in orbit)", async () => {
    const orbit = jest.fn().mockResolvedValue({});
    const docked = ship({ nav: { systemSymbol: "X1", waypointSymbol: "X1-BELT", status: "DOCKED", route: { arrival: NOW.toISOString() } } });
    const first = await advanceMiningTask(ctx({ task: startMiningTask(task(), "X1-BELT"), ship: docked, clients: fakeGameClients({ orbit }) }));
    expect(orbit).toHaveBeenCalledWith("SHIP-1");
    expect(first).toMatchObject({ event: "mining_orbit", task: { phase: "TRAVEL_TO_ASTEROID" } });

    const orbiting = ship({ nav: { ...docked.nav, status: "IN_ORBIT" } });
    const second = await advanceMiningTask(ctx({ task: first?.task ?? task(), ship: orbiting }));
    expect(second).toMatchObject({ event: "mining_arrived", task: { phase: "SURVEY" } });
  });

  it.each([
    ["mining", () => advanceMiningTask(ctx({ task: task(), ship: inFlightTo("X1-OTHER") }))],
    ["scout", () => advanceScoutTask(ctx({ task: task({ taskKind: "scout", phase: "SCOUT_TRAVEL" }), ship: inFlightTo("X1-OTHER") }))],
    [
      "contract",
      () =>
        advanceContractTask({
          ...ctx({ task: task({ taskKind: "contract", phase: "CONTRACT_TRAVEL_TO_DESTINATION", contractId: "C-1" }), ship: inFlightTo("X1-OTHER") }),
          contract,
        }),
    ],
  ])("%s: a ship flying to another waypoint is left to land, never moved on to the next phase", async (_kind, advance) => {
    expect(await advance()).toBeNull();
  });

  it("mining: once it lands elsewhere it is sent on to the field", async () => {
    const navigate = jest.fn().mockResolvedValue({ data: { nav: { route: { arrival: new Date(NOW.getTime() + 60_000).toISOString() } } } });
    const landed = ship({ nav: { systemSymbol: "X1", waypointSymbol: "X1-OTHER", status: "IN_ORBIT", route: { arrival: NOW.toISOString() } } });
    // meta#457: travel reads the stored waypoints before it flies.
    const getSystemWaypoints = () =>
      Promise.resolve([
        { symbol: "X1-OTHER", type: "PLANET", x: 0, y: 0, traits: [] },
        { symbol: "X1-BELT", type: "PLANET", x: 3, y: 4, traits: [{ symbol: "MARKETPLACE" }] },
      ]);
    const result = await advanceMiningTask(ctx({ task: task(), ship: landed, clients: fakeGameClients({ navigate, getSystemWaypoints, getStoredMarket, getStoredMarkets }) }));
    expect(navigate).toHaveBeenCalledWith("SHIP-1", "X1-BELT");
    expect(result).toMatchObject({ event: "mining_navigate", task: { phase: "TRAVEL_TO_ASTEROID" } });
  });

  it("mining: a ship flying to the field itself still resumes its wait", async () => {
    const result = await advanceMiningTask(ctx({ task: task(), ship: inFlightTo("X1-BELT") }));
    expect(result).toMatchObject({ event: "mining_travel_resumed" });
  });
});

function inFlightTo(waypoint: string): ShipSnapshot {
  return ship({
    nav: { systemSymbol: "X1", waypointSymbol: waypoint, status: "IN_TRANSIT", route: { arrival: new Date(NOW.getTime() + 60_000).toISOString() } },
  });
}
