import type { ShipSnapshot, SurveyData } from "../gameClients";
import { UpstreamCallError } from "../gameClients";
import { advanceMiningTask } from "../miningTask";
import type { ShipTask } from "../shipTaskRepo";
import { fakeGameClients, storedMarketsOf } from "../testSupport/fakeGameClients";

/**
 * Every tick a mining task can have, whole: the next task, the event, its detail and every client call in order, so a
 * call made twice fails. The expected values are literals, so the file pins the behaviour whatever produces it
 * (meta#448).
 */

const NOW = new Date("2026-01-01T00:00:00Z");
const BEGAN = new Date("2025-12-31T23:00:00Z");
const LATER = new Date("2026-01-01T01:00:00Z");

const survey: SurveyData = {
  signature: "S-1",
  symbol: "X1-BELT",
  deposits: [{ symbol: "IRON_ORE" }],
  expiration: LATER.toISOString(),
  size: "SMALL",
};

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
  cycleId: "cycle-1",
  cycleBeganAt: BEGAN,
  ...overrides,
});

interface ShipAt {
  at?: string;
  status?: ShipSnapshot["nav"]["status"];
  fuel?: number;
  tank?: number;
  cargo?: [string, number][];
  arrival?: Date;
  cooldown?: Date;
}

const ship = ({ at = "X1-BELT", status = "IN_ORBIT", fuel = 100, tank = 100, cargo = [], arrival = NOW, cooldown }: ShipAt = {}): ShipSnapshot => ({
  symbol: "SHIP-1",
  nav: { systemSymbol: "X1", waypointSymbol: at, status, route: { arrival: arrival.toISOString() } },
  cooldown: { expiration: cooldown?.toISOString() ?? null },
  fuel: { current: fuel, capacity: tank },
  cargo: {
    units: cargo.reduce((n, [, units]) => n + units, 0),
    capacity: 10,
    inventory: cargo.map(([symbol, units]) => ({ symbol, units })),
  },
});

const waypoint = (symbol: string, x: number, ...traits: string[]) => ({
  symbol,
  type: "PLANET",
  x,
  y: 0,
  traits: traits.map((t) => ({ symbol: t })),
});
const WAYPOINTS = [waypoint("X1-MARKET", 0, "MARKETPLACE"), waypoint("X1-BELT", 40)];

const priced = (symbol: string, ...goods: string[]) => ({
  symbol,
  exchange: [{ symbol: "FUEL" }],
  tradeGoods: goods.map((good) => ({ symbol: good, sellPrice: 50, purchasePrice: 60 })),
});

const flight = {
  data: {
    nav: {
      route: { origin: { x: 0, y: 0 }, destination: { x: 60, y: 0 }, departureTime: NOW.toISOString(), arrival: LATER.toISOString() },
    },
  },
};

type Stubs = Record<string, (...args: unknown[]) => unknown>;

/** The defaults: the market 40 from the field, buying iron and selling FUEL. */
const stubs: Stubs = {
  getSystemWaypoints: () => Promise.resolve(WAYPOINTS),
  getStoredMarket: (symbol) => Promise.resolve(priced(symbol as string, "IRON_ORE")),
  getFreshMarket: (symbol) => Promise.resolve(priced(symbol as string, "IRON_ORE")),
  orbit: () => Promise.resolve({}),
  dock: () => Promise.resolve({}),
  refuel: () => Promise.resolve({ data: { transaction: { units: 1, totalPrice: 70 } } }),
  navigate: () => Promise.resolve(flight),
  survey: () => Promise.resolve({ data: { surveys: [survey], cooldown: { expiration: LATER.toISOString() } } }),
  extractWithSurvey: () =>
    Promise.resolve({ data: { extraction: { yield: { symbol: "IRON_ORE", units: 3 } }, cooldown: { expiration: LATER.toISOString() } } }),
  sell: () => Promise.resolve({ data: { transaction: { totalPrice: 500 } } }),
};

const MODEL = { speedUnitsPerHour: 10, fuelCreditsPerUnitDistance: 2, overheadHours: 0, fuelPerDistance: 1, fuelRateSource: "ship" as const };

/** One tick, and every client call it made: `[name, ...args]`. */
async function tick(t: ShipTask, s: ShipSnapshot, clients: Stubs = {}) {
  const calls: unknown[][] = [];
  // The system read lists what the case's per-waypoint rows hold, and fails as they do.
  const merged: Stubs = { ...stubs, ...clients };
  merged.getStoredMarkets = async () =>
    storedMarketsOf(merged.getStoredMarket as never, (await merged.getSystemWaypoints()) as { symbol: string }[])();
  const recorded = Object.fromEntries(
    Object.entries(merged).map(([name, stub]) => [
      name,
      (...args: unknown[]) => {
        calls.push([name, ...args]);
        return stub(...args);
      },
    ])
  );
  const result = await advanceMiningTask({
    task: t,
    ship: s,
    clients: fakeGameClients(recorded),
    clock: { now: () => NOW },
    sellModel: () => Promise.resolve(MODEL),
  });
  return { result, calls };
}

/** The calls that reach the game; the rest are reads of stored data (`getFreshMarket` is the docked price read). */
const GAME = ["orbit", "dock", "refuel", "navigate", "survey", "extractWithSurvey", "sell"];
const gameCalls = (calls: unknown[][]) => calls.filter(([name]) => GAME.includes(name as string));
const ID = { shipSymbol: "SHIP-1" };

describe("mining travel", () => {
  const legs = [
    { phase: "TRAVEL_TO_ASTEROID", next: "SURVEY", from: "X1-MARKET", to: "X1-BELT", extra: {} },
    { phase: "TRAVEL_TO_MARKET", next: "SELL", from: "X1-BELT", to: "X1-MARKET", extra: { marketWaypoint: "X1-MARKET", tradeSymbol: "IRON_ORE" } },
  ] as const;

  describe.each(legs)("$phase", ({ phase, next, from, to, extra }) => {
    const t = task({ phase, ...extra });
    const after = (overrides: Partial<ShipTask>) => task({ phase, ...extra, ...overrides });

    it("leaves the dock first", async () => {
      const { result, calls } = await tick(t, ship({ at: from, status: "DOCKED" }));

      expect(result).toStrictEqual({ task: t, event: "mining_orbit", detail: ID });
      expect(gameCalls(calls)).toEqual([["orbit", "SHIP-1"]]);
    });

    it("navigates and waits out the flight", async () => {
      const { result, calls } = await tick(t, ship({ at: from }));

      expect(result).toEqual({
        task: after({ waitingUntil: LATER, cycleStartedAt: NOW, cycleTravelDistance: 60 }),
        event: "mining_navigate",
        detail: { ...ID, destination: to, arrival: LATER.toISOString(), distance: 60, hours: 1 },
        observations: { travel: { distance: 60, hours: 1 } },
        flight: expect.objectContaining({ distance: 60 }) as unknown,
      });
      expect(gameCalls(calls)).toEqual([["navigate", "SHIP-1", to]]);
    });

    it("picks the wait up from a ship already flying there", async () => {
      const { result, calls } = await tick(t, ship({ at: to, status: "IN_TRANSIT", arrival: LATER }));

      expect(result).toStrictEqual({
        task: after({ waitingUntil: LATER }),
        event: "mining_travel_resumed",
        detail: { ...ID, arrival: LATER.toISOString() },
      });
      expect(calls).toEqual([]);
    });

    it("does nothing while the ship flies somewhere else", async () => {
      const { result, calls } = await tick(t, ship({ at: from, status: "IN_TRANSIT", arrival: LATER }));

      expect(result).toBeNull();
      expect(calls).toEqual([]);
    });

    it("moves on when it is there", async () => {
      const { result, calls } = await tick(t, ship({ at: to }));

      expect(result).toStrictEqual({ task: task({ phase: next, ...extra }), event: "mining_arrived", detail: { ...ID, waypoint: to } });
      expect(calls).toEqual([]);
    });

    it("does nothing while its wait is pending", async () => {
      const { result, calls } = await tick(after({ waitingUntil: LATER }), ship({ at: to, status: "IN_TRANSIT" }));

      expect(result).toBeNull();
      expect(calls).toEqual([]);
    });

    it("moves on once its wait elapsed, with no call", async () => {
      const { result, calls } = await tick(after({ waitingUntil: NOW }), ship({ at: to }));

      expect(result).toStrictEqual({
        task: task({ phase: next, ...extra }),
        event: "mining_wait_resolved",
        detail: { ...ID, from: phase, to: next },
      });
      expect(calls).toEqual([]);
    });

    it("stays on the leg when the wait ended at a stop", async () => {
      const { result } = await tick(after({ waitingUntil: NOW }), ship({ at: "X1-STOP" }));

      expect(result).toStrictEqual({ task: t, event: "mining_wait_resolved", detail: { ...ID, from: phase, to: phase } });
    });

    /** meta#457: the way is longer than the tank, over a refuel stop between. */
    const far = {
      getSystemWaypoints: () =>
        Promise.resolve([
          waypoint("X1-MARKET", 0, "MARKETPLACE"),
          waypoint("X1-STOP", 90, "MARKETPLACE"),
          waypoint("X1-BELT", 180),
          waypoint("X1-PAST", 185, "MARKETPLACE"),
        ]),
    };

    it("flies on over a stop when the way is longer than the tank", async () => {
      const { result, calls } = await tick(t, ship({ at: from, fuel: 100 }), far);

      expect(result).toMatchObject({ event: "mining_navigate", detail: { destination: "X1-STOP", finalDestination: to } });
      expect(gameCalls(calls)).toEqual([["navigate", "SHIP-1", "X1-STOP"]]);
    });

    it("docks and refuels at the stop before it flies on", async () => {
      const at = ship({ at: "X1-STOP", fuel: 10 });
      const docking = await tick(t, at, far);
      const refuelling = await tick(t, ship({ at: "X1-STOP", fuel: 10, status: "DOCKED" }), far);

      expect(docking.result).toStrictEqual({ task: t, event: "mining_dock", detail: ID });
      expect(refuelling.result).toStrictEqual({
        task: t,
        event: "mining_refuel",
        detail: { ...ID, fuelUnits: 1, fuelCredits: 70 },
        observations: { refuel: { distance: 1, fuelCredits: 70 } },
      });
      expect(gameCalls(refuelling.calls)).toEqual([["refuel", "SHIP-1"]]);
    });
  });

  it("orbits a ship docked at its field before it arrives (meta#191)", async () => {
    const { result, calls } = await tick(task(), ship({ status: "DOCKED" }));

    expect(result).toStrictEqual({ task: task(), event: "mining_orbit", detail: ID });
    expect(calls).toEqual([["orbit", "SHIP-1"]]);
  });

  /** meta#456: the field 60 away with a tank of 100, and FUEL nowhere to leave it by. */
  const noWayOut = {
    getSystemWaypoints: () => Promise.resolve([waypoint("X1-MARKET", 0, "MARKETPLACE"), waypoint("X1-BELT", 60)]),
    getStoredMarket: () => Promise.resolve({ symbol: "X1-MARKET", exchange: [] }),
  };
  const stranded = ship({ at: "X1-MARKET", fuel: 100 });

  it("sells the ore aboard when the field cannot be left", async () => {
    const t = task({ tradeSymbol: "IRON_ORE", marketWaypoint: "X1-OLD", survey });
    const { result, calls } = await tick(t, ship({ at: "X1-MARKET", cargo: [["IRON_ORE", 4]] }), noWayOut);

    expect(result).toStrictEqual({
      task: task({ phase: "TRAVEL_TO_MARKET", tradeSymbol: "IRON_ORE" }),
      event: "mining_no_way_out",
      detail: { ...ID, asteroidWaypoint: "X1-BELT" },
    });
    expect(gameCalls(calls)).toEqual([]);
  });

  it("drops the mark of ore emptied by hand when the field cannot be left", async () => {
    const { result } = await tick(task({ tradeSymbol: "IRON_ORE" }), stranded, noWayOut);

    expect(result).toStrictEqual({ task: task(), event: "mining_no_way_out", detail: { ...ID, asteroidWaypoint: "X1-BELT" } });
  });

  it("fails a flight with no way out and nothing at stake", async () => {
    await expect(tick(task(), stranded, noWayOut)).rejects.toThrow("that leaves a way out");
  });
});

describe("mining survey", () => {
  const at = task({ phase: "SURVEY" });

  it("surveys and waits out the cooldown, still on the step", async () => {
    const { result, calls } = await tick(at, ship());

    expect(result).toStrictEqual({
      task: task({ phase: "SURVEY", survey, waitingUntil: LATER }),
      event: "mining_survey",
      detail: { ...ID, signature: "S-1" },
    });
    expect(calls).toEqual([["survey", "SHIP-1"]]);
  });

  it("keeps no survey when the game gives none", async () => {
    const { result } = await tick(at, ship(), {
      survey: () => Promise.resolve({ data: { surveys: [], cooldown: { expiration: LATER.toISOString() } } }),
    });

    expect(result).toStrictEqual({
      task: task({ phase: "SURVEY", waitingUntil: LATER }),
      event: "mining_survey",
      detail: { ...ID, signature: undefined },
    });
  });

  it("moves on to extract once the wait elapsed", async () => {
    const { result, calls } = await tick(task({ phase: "SURVEY", survey, waitingUntil: NOW }), ship());

    expect(result).toStrictEqual({
      task: task({ phase: "EXTRACT", survey }),
      event: "mining_wait_resolved",
      detail: { ...ID, from: "SURVEY", to: "EXTRACT" },
    });
    expect(calls).toEqual([]);
  });

  it("waits out the ship's own cooldown first", async () => {
    const { result, calls } = await tick(at, ship({ cooldown: LATER }));

    expect(result).toStrictEqual({
      task: task({ phase: "SURVEY", waitingUntil: LATER }),
      event: "mining_cooldown_wait",
      detail: { ...ID, phase: "SURVEY" },
    });
    expect(calls).toEqual([]);
  });

  it("goes on to extract with a survey already there", async () => {
    const { result, calls } = await tick(task({ phase: "SURVEY", survey }), ship());

    expect(result).toStrictEqual({ task: task({ phase: "EXTRACT", survey }), event: "mining_survey_ready", detail: ID });
    expect(calls).toEqual([]);
  });
});

/** meta#453: hand work. Both steps need orbit at the field. */
describe.each(["SURVEY", "EXTRACT"] as const)("hand work in %s", (phase) => {
  const t = task({ phase, survey });
  const back = task({ phase: "TRAVEL_TO_ASTEROID", survey });

  it("orbits a ship docked at the field", async () => {
    const { result, calls } = await tick(t, ship({ status: "DOCKED" }));

    expect(result).toStrictEqual({ task: back, event: "mining_orbit", detail: ID });
    expect(calls).toEqual([["orbit", "SHIP-1"]]);
  });

  it("flies back from elsewhere", async () => {
    const { result, calls } = await tick(t, ship({ at: "X1-MARKET" }));

    expect(result).toMatchObject({ event: "mining_navigate", task: { phase: "TRAVEL_TO_ASTEROID", waitingUntil: LATER } });
    expect(gameCalls(calls)).toEqual([["navigate", "SHIP-1", "X1-BELT"]]);
  });

  it("waits for a ship flying to the field", async () => {
    const { result } = await tick(t, ship({ status: "IN_TRANSIT", arrival: LATER }));

    expect(result).toStrictEqual({
      task: { ...back, waitingUntil: LATER },
      event: "mining_travel_resumed",
      detail: { ...ID, arrival: LATER.toISOString() },
    });
  });

  it("does nothing while the ship flies elsewhere", async () => {
    const { result, calls } = await tick(t, ship({ at: "X1-MARKET", status: "IN_TRANSIT", arrival: LATER }));

    expect(result).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe("mining extract", () => {
  const at = task({ phase: "EXTRACT", survey });
  const refused = { extractWithSurvey: () => Promise.reject(new UpstreamCallError("refused", "rejected")) };

  it("extracts and waits, the units tallied", async () => {
    const { result, calls } = await tick(task({ phase: "EXTRACT", survey, cycleUnitsExtracted: 2 }), ship());

    expect(result).toStrictEqual({
      task: task({ phase: "EXTRACT", survey, tradeSymbol: "IRON_ORE", cycleUnitsExtracted: 5, waitingUntil: LATER }),
      event: "mining_extract",
      detail: { ...ID, tradeSymbol: "IRON_ORE", units: 3 },
    });
    expect(calls).toEqual([["extractWithSurvey", "SHIP-1", survey]]);
  });

  it("stays on the step once the wait elapsed", async () => {
    const { result } = await tick(task({ phase: "EXTRACT", survey, waitingUntil: NOW }), ship());

    expect(result).toStrictEqual({ task: at, event: "mining_wait_resolved", detail: { ...ID, from: "EXTRACT", to: "EXTRACT" } });
  });

  it("goes to market with a full hold, wherever the ship is", async () => {
    const { result, calls } = await tick(at, ship({ at: "X1-MARKET", status: "DOCKED", cargo: [["IRON_ORE", 10]], cooldown: LATER }));

    expect(result).toStrictEqual({
      task: task({ phase: "TRAVEL_TO_MARKET" }),
      event: "mining_cargo_full",
      detail: { ...ID, units: 10 },
    });
    expect(calls).toEqual([]);
  });

  it("waits out the ship's own cooldown first", async () => {
    const { result } = await tick(at, ship({ cooldown: LATER }));

    expect(result).toStrictEqual({
      task: task({ phase: "EXTRACT", survey, waitingUntil: LATER }),
      event: "mining_cooldown_wait",
      detail: { ...ID, phase: "EXTRACT" },
    });
  });

  it.each([
    ["no", null],
    ["a run-out", { ...survey, expiration: NOW.toISOString() }],
  ])("surveys again with %s survey", async (_name, held) => {
    const { result, calls } = await tick(task({ phase: "EXTRACT", survey: held }), ship());

    expect(result).toStrictEqual({ task: task({ phase: "SURVEY" }), event: "mining_survey_expired", detail: ID });
    expect(calls).toEqual([]);
  });

  it("leaves a first refusal to the retry budget", async () => {
    await expect(tick(at, ship({ cargo: [["IRON_ORE", 3]] }), refused)).rejects.toThrow("refused");
  });

  it("sells the ore aboard after a second refusal (meta#532)", async () => {
    const t = task({ phase: "EXTRACT", survey, marketWaypoint: "X1-OLD", failureCount: 1 });
    const { result } = await tick(t, ship({ cargo: [["IRON_ORE", 3]] }), refused);

    expect(result).toStrictEqual({
      task: task({ phase: "TRAVEL_TO_MARKET", failureCount: 1 }),
      event: "mining_extract_refused",
      detail: ID,
    });
  });

  it("drops the mark of ore emptied by hand after a second refusal", async () => {
    const t = task({ phase: "EXTRACT", survey, tradeSymbol: "IRON_ORE", failureCount: 1 });
    const { result } = await tick(t, ship(), refused);

    expect(result).toStrictEqual({ task: { ...t, tradeSymbol: null }, event: "mining_extract_refused", detail: ID });
  });

  it("goes on failing with nothing aboard", async () => {
    await expect(tick(task({ phase: "EXTRACT", survey, failureCount: 1 }), ship(), refused)).rejects.toThrow("refused");
  });

  it("never sells on an outage", async () => {
    const down = { extractWithSurvey: () => Promise.reject(new UpstreamCallError("down", "unavailable")) };

    await expect(tick(task({ phase: "EXTRACT", survey, failureCount: 1 }), ship({ cargo: [["IRON_ORE", 3]] }), down)).rejects.toThrow("down");
  });
});

describe("mining market choice", () => {
  const at = task({ phase: "TRAVEL_TO_MARKET", tradeSymbol: "COPPER_ORE" });
  const two = {
    getSystemWaypoints: () =>
      Promise.resolve([waypoint("X1-NEAR", 50, "MARKETPLACE"), waypoint("X1-DULL", 55, "MARKETPLACE"), waypoint("X1-BELT", 60)]),
    getStoredMarket: (symbol: unknown) => Promise.resolve(priced(symbol as string, symbol === "X1-NEAR" ? "IRON_ORE" : "SILVER")),
  };

  it("picks the buyer of the first good aboard, not of the last one mined, with no flight that tick", async () => {
    const { result, calls } = await tick(at, ship({ cargo: [["IRON_ORE", 6], ["COPPER_ORE", 2]] }), two);

    expect(result).toStrictEqual({
      task: { ...at, marketWaypoint: "X1-NEAR" },
      event: "mining_market_selected",
      detail: {
        ...ID,
        market: "X1-NEAR",
        tradeSymbol: "IRON_ORE",
        units: 6,
        distance: 10,
        fuelUnits: 10,
        fuelCost: 20,
        unitPrice: 50,
        hours: 1,
        creditsPerHour: 280,
        fuelRateSource: "ship",
        marketsChecked: ["X1-NEAR", "X1-DULL"],
      },
    });
    expect(gameCalls(calls)).toEqual([]);
  });

  it("shops for the last good mined with an empty hold", async () => {
    const { result } = await tick(task({ phase: "TRAVEL_TO_MARKET", tradeSymbol: "IRON_ORE" }), ship(), two);

    expect(result).toMatchObject({ event: "mining_market_selected", detail: { tradeSymbol: "IRON_ORE", units: 0 } });
  });

  it("takes a market that only lists the good when none has a price", async () => {
    const listed = { ...two, getStoredMarket: (symbol: unknown) => Promise.resolve({ symbol, imports: [{ symbol: "IRON_ORE" }] }) };
    const { result } = await tick(task({ phase: "TRAVEL_TO_MARKET" }), ship({ cargo: [["IRON_ORE", 6]] }), listed);

    expect(result).toMatchObject({ event: "mining_market_selected", task: { marketWaypoint: "X1-DULL" } });
  });

  it("stalls with no buyer at all", async () => {
    const { result } = await tick(at, ship({ cargo: [["GOLD", 6]] }), two);

    expect(result).toStrictEqual({
      task: at,
      event: "mining_no_market_found",
      detail: { ...ID, tradeSymbol: "GOLD", outOfRange: 0 },
      stalled: true,
    });
  });

  it("fails the tick when no buyer is known and a row cannot be read", async () => {
    const down = { ...two, getStoredMarket: () => Promise.reject(new UpstreamCallError("down", "unavailable")) };

    await expect(tick(at, ship({ cargo: [["IRON_ORE", 6]] }), down)).rejects.toThrow("down");
  });
});

describe("mining sell", () => {
  const at = task({ phase: "SELL", marketWaypoint: "X1-MARKET", tradeSymbol: "IRON_ORE", cycleRevenue: 100 });
  const docked = (cargo: [string, number][] = [["IRON_ORE", 6]]) => ship({ at: "X1-MARKET", status: "DOCKED", cargo });
  const refreshed = { marketsRefreshed: ["X1-MARKET"] };

  it("docks first", async () => {
    const { result, calls } = await tick(at, ship({ at: "X1-MARKET", cargo: [["IRON_ORE", 6]] }));

    expect(result).toStrictEqual({ task: at, event: "mining_dock", detail: ID });
    expect(calls).toEqual([["dock", "SHIP-1"]]);
  });

  it("sells one good a tick and stays for the next one", async () => {
    const market = priced("X1-MARKET", "IRON_ORE", "COPPER_ORE");
    const { result, calls } = await tick(at, docked([["GOLD", 1], ["COPPER_ORE", 2], ["IRON_ORE", 3]]), {
      getStoredMarket: () => Promise.resolve(market),
      getFreshMarket: () => Promise.resolve(market),
    });

    expect(result).toStrictEqual({
      task: { ...at, cycleRevenue: 600 },
      event: "mining_sell",
      detail: { ...ID, tradeSymbol: "COPPER_ORE", units: 2, totalPrice: 500, asteroidWaypoint: "X1-BELT" },
      observations: refreshed,
    });
    expect(gameCalls(calls)).toEqual([["sell", "SHIP-1", "COPPER_ORE", 2, { price: 50, more: false }]]);
  });

  it("keeps the step and counts nothing when the sale is refused", async () => {
    await expect(
      tick(at, docked(), { sell: () => Promise.reject(new UpstreamCallError("refused", "rejected")) })
    ).rejects.toThrow("refused");
  });

  it("shops again when this market buys nothing aboard", async () => {
    const { result, calls } = await tick(at, docked([["GOLD", 1], ["SILVER", 2]]));

    expect(result).toStrictEqual({
      task: task({ phase: "TRAVEL_TO_MARKET", tradeSymbol: "IRON_ORE", cycleRevenue: 100 }),
      event: "mining_market_reselect",
      detail: { ...ID, market: "X1-MARKET", reason: "market doesn't buy any remaining cargo good", remaining: ["GOLD", "SILVER"] },
      observations: refreshed,
    });
    expect(gameCalls(calls)).toEqual([]);
  });

  it("waits at a market with no prices", async () => {
    const blind = () => Promise.resolve({ symbol: "X1-MARKET" });
    const { result, calls } = await tick(at, docked(), { getStoredMarket: blind, getFreshMarket: blind });

    expect(result).toStrictEqual({
      task: at,
      event: "mining_no_market_found",
      detail: { ...ID, market: "X1-MARKET", tradeSymbol: "IRON_ORE", outOfRange: 0 },
      stalled: true,
    });
    expect(gameCalls(calls)).toEqual([]);
  });

  it("goes back to the market leg from elsewhere, refuelling where FUEL is sold", async () => {
    const t = { ...at, marketWaypoint: "X1-OTHER" };
    const { result, calls } = await tick(t, docked());

    expect(result).toStrictEqual({
      task: { ...t, phase: "TRAVEL_TO_MARKET" },
      event: "mining_not_at_target",
      detail: { ...ID, waypoint: "X1-MARKET", target: "X1-OTHER", fuelUnits: 1, fuelCredits: 70 },
      observations: { refuel: { distance: 1, fuelCredits: 70 } },
    });
    expect(gameCalls(calls)).toEqual([["refuel", "SHIP-1"]]);
  });

  it("refuels with the hold empty, still on the step", async () => {
    const { result, calls } = await tick(at, ship({ at: "X1-MARKET", status: "DOCKED", fuel: 40 }));

    expect(result).toStrictEqual({
      task: at,
      event: "mining_refuel",
      detail: { ...ID, fuelUnits: 1, fuelCredits: 70 },
      observations: { refuel: { distance: 1, fuelCredits: 70 } },
    });
    expect(gameCalls(calls)).toEqual([["refuel", "SHIP-1"]]);
  });

  const ran = { ...at, cycleStartedAt: BEGAN, cycleTravelDistance: 120, cycleUnitsExtracted: 10 };
  const summary = { asteroidWaypoint: "X1-BELT", revenue: 100, cycleHours: 1, travelDistance: 120, unitsExtracted: 10 };

  it("ends the cycle with the hold empty and the tank full: one observation, a finished cycle", async () => {
    const { result, calls } = await tick(ran, docked([]));

    expect(result).toMatchObject({
      event: "mining_cycle_complete",
      detail: { ...ID, ...summary },
      observations: { miningCycle: summary },
      finished: true,
    });
    expect(result?.task).toMatchObject({ asteroidWaypoint: null, marketWaypoint: null, cycleRevenue: 0, cycleId: null, waitingUntil: null });
    expect(gameCalls(calls)).toEqual([]);
  });

  it("counts no finished cycle for a hold emptied by hand, and no observation with no hours", async () => {
    const { result } = await tick({ ...at, cycleRevenue: 0 }, docked([]));

    expect(result).toStrictEqual({
      task: expect.objectContaining({ asteroidWaypoint: null }) as unknown,
      event: "mining_cycle_complete",
      detail: { ...ID, ...summary, revenue: 0, cycleHours: 0, travelDistance: 0, unitsExtracted: 0 },
    });
  });
});

describe("a mining task that cannot run", () => {
  it.each(["TRAVEL_TO_ASTEROID", "SURVEY", "EXTRACT", "TRAVEL_TO_MARKET", "SELL"] as const)("needs its field in %s", async (phase) => {
    await expect(tick(task({ phase, asteroidWaypoint: null }), ship())).rejects.toThrow("task is missing its asteroidWaypoint");
  });

  it("needs a market to sell at", async () => {
    await expect(tick(task({ phase: "SELL" }), ship({ status: "DOCKED", cargo: [["IRON_ORE", 1]] }))).rejects.toThrow(
      "task is missing its marketWaypoint"
    );
  });

  it("refuses another kind's phase", async () => {
    await expect(tick(task({ phase: "SCOUT_TRAVEL" }), ship())).rejects.toThrow("mining task cannot advance from phase SCOUT_TRAVEL");
  });
});
