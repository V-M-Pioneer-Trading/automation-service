import type { Clock } from "../clock";
import type { GameClients, ShipSnapshot } from "../gameClients";
import { advanceScoutTask } from "../scoutTask";
import type { ShipTask } from "../shipTaskRepo";
import type { TaskContext } from "../taskFsm";
import { fakeGameClients } from "../testSupport/fakeGameClients";

/**
 * Every tick a scout can have, whole: the next task, the event, its detail and the observations.
 * The expected values are literals, so the file pins the behaviour whatever produces it (meta#445).
 */

const NOW = new Date("2026-01-01T00:00:00Z");
const clock: Clock = { now: () => NOW };
const LATER = new Date("2026-01-01T01:00:00Z");

const task = (overrides: Partial<ShipTask> = {}): ShipTask => ({
  shipSymbol: "SHIP-1",
  taskKind: "scout",
  phase: "SCOUT_TRAVEL",
  waitingUntil: null,
  survey: null,
  tradeSymbol: null,
  marketWaypoint: null,
  asteroidWaypoint: "X1-MARKET",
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

const ship = (
  waypointSymbol: string,
  status: ShipSnapshot["nav"]["status"],
  fuel = 100,
  arrival = NOW.toISOString()
): ShipSnapshot => ({
  symbol: "SHIP-1",
  nav: { systemSymbol: "X1", waypointSymbol, status, route: { arrival } },
  cooldown: { expiration: null },
  fuel: { current: fuel, capacity: 100 },
  cargo: { units: 0, capacity: 10, inventory: [] },
});

/** The stored waypoints travel judges fuel over (meta#457). */
const getSystemWaypoints: GameClients["getSystemWaypoints"] = () =>
  Promise.resolve([
    { symbol: "X1-BELT", type: "ASTEROID_FIELD", x: 0, y: 0, traits: [] },
    { symbol: "X1-MARKET", type: "PLANET", x: 3, y: 4, traits: [{ symbol: "MARKETPLACE" }] },
  ]);

const tick = (t: ShipTask, s: ShipSnapshot, stubs: Partial<GameClients> = {}) => {
  const ctx: TaskContext = { task: t, ship: s, clients: fakeGameClients({ getSystemWaypoints, getStoredMarket: () => Promise.resolve({ symbol: "X1-MARKET", exchange: [{ symbol: "FUEL" }] }), ...stubs }), clock };
  return advanceScoutTask(ctx);
};

describe("scout ticks", () => {
  it("leaves the dock first", async () => {
    const orbit = jest.fn().mockResolvedValue({});

    const result = await tick(task(), ship("X1-BELT", "DOCKED"), { orbit });

    expect(result).toEqual({ task: task(), event: "scout_orbit", detail: { shipSymbol: "SHIP-1" } });
    expect(orbit).toHaveBeenCalledWith("SHIP-1");
  });

  it("navigates to its market and waits out the flight", async () => {
    const navigate = jest.fn().mockResolvedValue({
      data: {
        nav: {
          route: {
            origin: { x: 0, y: 0 },
            destination: { x: 3, y: 4 },
            departureTime: NOW.toISOString(),
            arrival: LATER.toISOString(),
          },
        },
      },
    });

    const result = await tick(task(), ship("X1-BELT", "IN_ORBIT"), { navigate });

    expect(result).toEqual({
      task: task({ waitingUntil: LATER, cycleStartedAt: NOW, cycleTravelDistance: 5 }),
      event: "scout_navigate",
      detail: { shipSymbol: "SHIP-1", destination: "X1-MARKET", arrival: LATER.toISOString(), distance: 5, hours: 1 },
      observations: { travel: { distance: 5, hours: 1 } },
      // meta#392; the values are pinned in flightObservation.test.ts
      flight: expect.objectContaining({ distance: 5, hours: 1 }) as unknown,
    });
    expect(navigate).toHaveBeenCalledWith("SHIP-1", "X1-MARKET");
  });

  it("picks the wait up from a ship already flying to its market", async () => {
    const result = await tick(task(), ship("X1-MARKET", "IN_TRANSIT", 100, LATER.toISOString()));

    expect(result).toEqual({
      task: task({ waitingUntil: LATER }),
      event: "scout_travel_resumed",
      detail: { shipSymbol: "SHIP-1", arrival: LATER.toISOString() },
    });
  });

  it("does nothing while the ship flies somewhere else", async () => {
    await expect(tick(task(), ship("X1-BELT", "IN_TRANSIT", 100, LATER.toISOString()))).resolves.toBeNull();
  });

  it("moves on when it is at its market", async () => {
    const result = await tick(task(), ship("X1-MARKET", "IN_ORBIT"));

    expect(result).toEqual({
      task: task({ phase: "SCOUT_REFRESH" }),
      event: "scout_arrived",
      detail: { shipSymbol: "SHIP-1", waypoint: "X1-MARKET" },
    });
  });

  it("does nothing while a wait is pending", async () => {
    await expect(tick(task({ waitingUntil: LATER }), ship("X1-MARKET", "IN_TRANSIT"))).resolves.toBeNull();
  });

  it("resolves an elapsed wait as its whole tick", async () => {
    const result = await tick(task({ waitingUntil: NOW }), ship("X1-MARKET", "IN_ORBIT"));

    expect(result).toEqual({
      task: task({ phase: "SCOUT_REFRESH" }),
      event: "scout_wait_resolved",
      detail: { shipSymbol: "SHIP-1", from: "SCOUT_TRAVEL", to: "SCOUT_REFRESH" },
    });
  });

  it("docks before reading the market", async () => {
    const dock = jest.fn().mockResolvedValue({});

    const result = await tick(task({ phase: "SCOUT_REFRESH" }), ship("X1-MARKET", "IN_ORBIT", 40), { dock });

    expect(result).toEqual({ task: task({ phase: "SCOUT_REFRESH" }), event: "scout_dock", detail: { shipSymbol: "SHIP-1" } });
    expect(dock).toHaveBeenCalledWith("SHIP-1");
  });

  it("tops the tank up before reading the market", async () => {
    const refuel = jest.fn().mockResolvedValue({ data: { transaction: { units: 60, totalPrice: 120 } } });

    const result = await tick(task({ phase: "SCOUT_REFRESH" }), ship("X1-MARKET", "DOCKED", 40), { refuel, getStoredMarket: () => Promise.resolve({ symbol: "X1-MARKET", exchange: [{ symbol: "FUEL" }] }) });

    expect(result).toEqual({
      task: task({ phase: "SCOUT_REFRESH" }),
      event: "scout_refuel",
      detail: { shipSymbol: "SHIP-1", fuelUnits: 60, fuelCredits: 120 },
      observations: { refuel: { distance: 60, fuelCredits: 120 } },
    });
    expect(refuel).toHaveBeenCalledWith("SHIP-1");
  });

  it("reads the market and hands the ship back", async () => {
    const getFreshMarket = jest.fn().mockResolvedValue({ symbol: "X1-MARKET", tradeGoods: [{ symbol: "A" }, { symbol: "B" }] });

    const result = await tick(task({ phase: "SCOUT_REFRESH" }), ship("X1-MARKET", "DOCKED"), { getFreshMarket, getStoredMarket: () => Promise.resolve(null) });

    expect(result).toEqual({
      task: task({ taskKind: "mining", phase: "TRAVEL_TO_ASTEROID", asteroidWaypoint: null }),
      event: "scout_market_refresh",
      finished: true,
      detail: { shipSymbol: "SHIP-1", waypoint: "X1-MARKET", tradeGoodsCount: 2 },
      observations: { marketsRefreshed: ["X1-MARKET"] },
    });
    expect(getFreshMarket).toHaveBeenCalledWith("X1-MARKET");
  });

  it("refuses a phase that is not a scout's", async () => {
    await expect(tick(task({ phase: "SELL" }), ship("X1-MARKET", "DOCKED"))).rejects.toThrow(
      new Error("scout task cannot advance from phase SELL")
    );
  });

  it("refuses a task with no market to scout, before any game call", async () => {
    await expect(tick(task({ asteroidWaypoint: null }), ship("X1-BELT", "DOCKED"))).rejects.toThrow(
      new Error("task is missing its scout target")
    );
  });
});
