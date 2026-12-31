import { advanceContractTask } from "../contractTask";
import type { ContractRecord } from "../contractRepo";
import { UpstreamCallError, type Contract, type ShipSnapshot } from "../gameClients";
import type { ShipTask } from "../shipTaskRepo";
import { fakeGameClients, storedMarketsOf } from "../testSupport/fakeGameClients";

/**
 * Every tick a contract task can have, whole: the next task, the event, its detail and every client call in order,
 * so a call made twice fails. The expected values are literals, so the file pins the behaviour whatever produces it
 * (meta#447).
 */

const NOW = new Date("2026-01-01T00:00:00Z");
const BEGAN = new Date("2025-12-31T23:00:00Z");
const LATER = new Date("2026-01-01T01:00:00Z");

const task = (overrides: Partial<ShipTask> = {}): ShipTask => ({
  shipSymbol: "SHIP-1",
  taskKind: "contract",
  phase: "CONTRACT_TRAVEL_TO_MARKET",
  waitingUntil: null,
  survey: null,
  tradeSymbol: "IRON_ORE",
  marketWaypoint: "X1-MARKET",
  asteroidWaypoint: null,
  failureCount: 0,
  unrelatedFailureCount: 0,
  contractId: "C-1",
  destinationWaypoint: "X1-DEST",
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

const contract = (overrides: Partial<ContractRecord> = {}): ContractRecord => ({
  contractId: "C-1",
  tradeSymbol: "IRON_ORE",
  destinationWaypoint: "X1-DEST",
  unitsRequired: 10,
  totalPayment: 20_000,
  status: "assigned",
  expectedProfit: 15_000,
  cycleHours: 1,
  travelDistance: 30,
  procurementMarket: "X1-MARKET",
  operatorAccepted: false,
  ...overrides,
});

interface ShipAt {
  at?: string;
  status?: ShipSnapshot["nav"]["status"];
  fuel?: number;
  held?: number;
  other?: number;
  arrival?: Date;
  flightMode?: "CRUISE" | "BURN";
}

const ship = ({ at = "X1-MARKET", status = "DOCKED", fuel = 100, held = 0, other = 0, arrival = NOW, flightMode }: ShipAt = {}): ShipSnapshot => ({
  symbol: "SHIP-1",
  nav: { systemSymbol: "X1", waypointSymbol: at, status, route: { arrival: arrival.toISOString() }, ...(flightMode ? { flightMode } : {}) },
  cooldown: { expiration: null },
  fuel: { current: fuel, capacity: 100 },
  cargo: {
    units: held + other,
    capacity: 10,
    inventory: [
      ...(held > 0 ? [{ symbol: "IRON_ORE", units: held }] : []),
      ...(other > 0 ? [{ symbol: "OTHER", units: other }] : []),
    ],
  },
});

const game = (delivered = 0, overrides: Partial<Contract> = {}): Contract => ({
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

const flight = {
  data: {
    nav: {
      route: { origin: { x: 0, y: 0 }, destination: { x: 60, y: 0 }, departureTime: NOW.toISOString(), arrival: LATER.toISOString() },
    },
  },
};

type Stubs = Record<string, (...args: unknown[]) => unknown>;

/** The defaults: the delivery point 60 away, FUEL at both ends, the stored contract as the game shows it. */
const stubs: Stubs = {
  getSystemWaypoints: () =>
    Promise.resolve([
      { symbol: "X1-MARKET", type: "PLANET", x: 0, y: 0, traits: [{ symbol: "MARKETPLACE" }] },
      { symbol: "X1-DEST", type: "PLANET", x: 60, y: 0, traits: [{ symbol: "MARKETPLACE" }] },
    ]),
  getStoredMarket: (symbol) => Promise.resolve({ symbol, exchange: [{ symbol: "FUEL" }] }),
  getFreshMarket: (symbol) => Promise.resolve({ symbol, tradeGoods: [{ symbol: "IRON_ORE", sellPrice: 1, purchasePrice: 50 }] }),
  getContracts: () => Promise.resolve([game()]),
  orbit: () => Promise.resolve({}),
  dock: () => Promise.resolve({}),
  refuel: () => Promise.resolve({ data: { transaction: { units: 1, totalPrice: 70 } } }),
  navigate: () => Promise.resolve(flight),
  purchase: () => Promise.resolve({ data: { transaction: { totalPrice: 500 } } }),
  deliverContract: () => Promise.resolve({}),
  fulfillContract: () => Promise.resolve({ contract: { terms: { payment: { onFulfilled: 19000 } } } }),
};

interface Options {
  contract?: Partial<ContractRecord>;
  clients?: Stubs;
  alreadySent?: boolean;
}

/** One tick, and every client call it made: `[name, ...args]`. `beforePurchase` is listed where it ran. */
async function tick(t: ShipTask, s: ShipSnapshot, options: Options = {}) {
  const calls: unknown[][] = [];
  // The system read lists what the case's per-waypoint rows hold, and fails as they do.
  const merged: Stubs = { ...stubs, ...options.clients };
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
  const result = await advanceContractTask({
    task: t,
    ship: s,
    clients: fakeGameClients(recorded),
    clock: { now: () => NOW },
    contract: contract(options.contract),
    alreadySent: options.alreadySent,
    beforePurchase: () => {
      calls.push(["beforePurchase"]);
      return Promise.resolve();
    },
  });
  return { result, calls };
}

/** The calls that reach the game; the rest are reads of stored data. */
const GAME = ["orbit", "dock", "refuel", "navigate", "purchase", "deliverContract", "fulfillContract"];
const gameCalls = (calls: unknown[][]) => calls.filter(([name]) => GAME.includes(name as string));
const names = (calls: unknown[][]) => calls.map(([name]) => name);
const ID = { shipSymbol: "SHIP-1" };
/** The stop's one live read, then the stored reads the result is judged with (meta#607). */
const JUDGED = ["getFreshMarket", "getSystemWaypoints", "getStoredMarkets"];
const C = { shipSymbol: "SHIP-1", contractId: "C-1" };

describe("contract travel", () => {
  const legs = [
    { phase: "CONTRACT_TRAVEL_TO_MARKET", next: "CONTRACT_PURCHASE", from: "X1-DEST", to: "X1-MARKET" },
    { phase: "CONTRACT_TRAVEL_TO_DESTINATION", next: "CONTRACT_DELIVER", from: "X1-MARKET", to: "X1-DEST" },
  ] as const;

  describe.each(legs)("$phase", ({ phase, next, from, to }) => {
    const t = task({ phase });

    it("leaves the dock first", async () => {
      const { result, calls } = await tick(t, ship({ at: from }));

      expect(result).toEqual({ task: t, event: "contract_orbit", detail: ID });
      expect(gameCalls(calls)).toEqual([["orbit", "SHIP-1"]]);
    });

    it("navigates and waits out the flight", async () => {
      const { result, calls } = await tick(t, ship({ at: from, status: "IN_ORBIT" }));

      expect(result).toEqual({
        task: task({ phase, waitingUntil: LATER, cycleStartedAt: NOW, cycleTravelDistance: 60 }),
        event: "contract_navigate",
        detail: { ...ID, destination: to, arrival: LATER.toISOString(), distance: 60, hours: 1 },
        observations: { travel: { distance: 60, hours: 1 } },
        flight: expect.objectContaining({ distance: 60 }) as unknown,
      });
      expect(gameCalls(calls)).toEqual([["navigate", "SHIP-1", to]]);
    });

    it("picks the wait up from a ship already flying there", async () => {
      const { result, calls } = await tick(t, ship({ at: to, status: "IN_TRANSIT", arrival: LATER }));

      expect(result).toEqual({
        task: task({ phase, waitingUntil: LATER }),
        event: "contract_travel_resumed",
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

      expect(result).toEqual({ task: task({ phase: next }), event: "contract_arrived", detail: { ...ID, waypoint: to } });
      expect(calls).toEqual([]);
    });

    it("does nothing while its wait is pending", async () => {
      const { result, calls } = await tick(task({ phase, waitingUntil: LATER }), ship({ at: to, status: "IN_TRANSIT" }));

      expect(result).toBeNull();
      expect(calls).toEqual([]);
    });

    it("moves on once its wait elapsed, with no call", async () => {
      const { result, calls } = await tick(task({ phase, waitingUntil: NOW }), ship({ at: to }));

      expect(result).toEqual({
        task: task({ phase: next }),
        event: "contract_wait_resolved",
        detail: { ...ID, from: phase, to: next },
      });
      expect(calls).toEqual([]);
    });

    it("stays on the leg when the wait ended at a stop", async () => {
      const { result } = await tick(task({ phase, waitingUntil: NOW }), ship({ at: "X1-STOP" }));

      expect(result).toEqual({ task: task({ phase }), event: "contract_wait_resolved", detail: { ...ID, from: phase, to: phase } });
    });
  });

  it("needs a procurement market to fly to", async () => {
    await expect(tick(task(), ship(), { contract: { procurementMarket: null } })).rejects.toThrow(
      "task is missing its procurementMarket"
    );
  });

  it("refuels before the market leg when the trip on to the delivery point needs it", async () => {
    const { result, calls } = await tick(task(), ship({ at: "X1-DEST", fuel: 30 }));

    expect(result).toMatchObject({ event: "contract_refuel", task: task() });
    expect(gameCalls(calls)).toEqual([["refuel", "SHIP-1"]]);
  });

  it("flies the delivery leg with no procurement market", async () => {
    const { calls } = await tick(task({ phase: "CONTRACT_TRAVEL_TO_DESTINATION" }), ship({ held: 5 }), {
      contract: { procurementMarket: null },
    });

    expect(gameCalls(calls)).toEqual([["orbit", "SHIP-1"]]);
  });
});

describe("contract purchase", () => {
  const at = task({ phase: "CONTRACT_PURCHASE" });
  const onward = task({ phase: "CONTRACT_TRAVEL_TO_DESTINATION" });

  it("buys: one stored-copy read, then the mark, then one purchase", async () => {
    const { result, calls } = await tick(at, ship());

    expect(result).toEqual({
      task: onward,
      event: "contract_purchase",
      detail: { ...ID, tradeSymbol: "IRON_ORE", units: 10, totalPrice: 500 },
      spent: 500,
    });
    expect(names(calls)).toEqual(["getSystemWaypoints", "getContracts", ...JUDGED, "beforePurchase", "purchase"]);
    expect(calls.at(-1)).toEqual(["purchase", "SHIP-1", "IRON_ORE", 10, { price: 50, more: false }]);
  });

  it("buys what is owed less what is aboard, within the room", async () => {
    const { calls } = await tick(at, ship({ held: 2, other: 3 }));

    expect(gameCalls(calls)).toEqual([["purchase", "SHIP-1", "IRON_ORE", 5, { price: 50, more: false }]]);
  });

  it("buys all the same when the copy cannot be read", async () => {
    const { result, calls } = await tick(at, ship(), { clients: { getContracts: () => Promise.reject(new Error("down")) } });

    expect(result).toMatchObject({ event: "contract_purchase" });
    expect(names(calls)).toEqual(["getSystemWaypoints", "getContracts", ...JUDGED, "beforePurchase", "purchase"]);
  });

  it("buys nothing for a contract settled by hand", async () => {
    const { result, calls } = await tick(at, ship(), { clients: { getContracts: () => Promise.resolve([game(10, { fulfilled: true })]) } });

    expect(result).toEqual({ task: at, event: "contract_hand_work", detail: { ...C, kind: "fulfilled" }, handWork: { kind: "fulfilled", reason: "fulfilled in the game" } });
    expect(names(calls)).toEqual(["getSystemWaypoints", "getContracts"]);
  });

  it("docks first, with no read", async () => {
    const { result, calls } = await tick(at, ship({ status: "IN_ORBIT" }));

    expect(result).toEqual({ task: at, event: "contract_dock", detail: ID });
    expect(calls).toEqual([["dock", "SHIP-1"]]);
  });

  it("goes back to the market leg from elsewhere, refuelling where FUEL is sold", async () => {
    const target = { ...ID, waypoint: "X1-DEST", target: "X1-MARKET" };

    const refuelled = await tick(at, ship({ at: "X1-DEST" }));
    const dry = await tick(at, ship({ at: "X1-DEST" }), { clients: { getStoredMarket: () => Promise.resolve({ symbol: "X1-DEST" }) } });

    expect(refuelled.result).toEqual({
      task: task(),
      event: "contract_not_at_target",
      detail: { ...target, fuelUnits: 1, fuelCredits: 70 },
      observations: { refuel: { distance: 1, fuelCredits: 70 } },
    });
    expect(names(refuelled.calls)).toEqual(["getStoredMarket", "refuel"]);
    expect(dry.result).toEqual({ task: task(), event: "contract_not_at_target", detail: target });
    expect(names(dry.calls)).toEqual(["getStoredMarket"]);
  });

  it("tops the tank up before buying", async () => {
    const { result, calls } = await tick(at, ship({ fuel: 70 }));

    expect(result).toEqual({
      task: at,
      event: "contract_refuel",
      detail: { ...ID, fuelUnits: 1, fuelCredits: 70 },
      observations: { refuel: { distance: 1, fuelCredits: 70 } },
    });
    expect(names(calls)).toEqual(["getStoredMarket", "refuel"]);
  });

  it("turns to selling when other goods fill the hold", async () => {
    const { result, calls } = await tick(at, ship({ other: 10 }));

    expect(result).toEqual({ task: task({ phase: "CONTRACT_TRAVEL_TO_SELL", marketWaypoint: null }), event: "contract_hold_full", detail: C });
    expect(calls).toEqual([]);
  });

  it.each([
    ["the hold already has what is owed", ship({ held: 10, at: "X1-DEST" }), "cargo already holds what's owed"],
    ["the hold is full with some of the good to deliver", ship({ held: 2, other: 8 }), "cargo full"],
  ])("skips the purchase when %s", async (_what, s, reason) => {
    const { result, calls } = await tick(at, s);

    expect(result).toEqual({ task: onward, event: "contract_purchase_skipped", detail: { ...ID, reason } });
    expect(calls).toEqual([]);
  });

  it("delivers what arrived of a purchase already sent, with no call", async () => {
    const { result, calls } = await tick(at, ship({ held: 3 }), { alreadySent: true });

    expect(result).toEqual({
      task: onward,
      event: "contract_purchase_skipped",
      detail: { ...ID, reason: "this cycle already sent its purchase" },
    });
    expect(calls).toEqual([]);
  });

  it("sends nothing when a purchase already sent left nothing aboard", async () => {
    await expect(tick(at, ship({ status: "IN_ORBIT" }), { alreadySent: true })).rejects.toThrow(UpstreamCallError);
  });

  it("gives the contract back when the delivery point is out of range", async () => {
    const { result, calls } = await tick(at, ship({ flightMode: "BURN" }));

    expect(result).toEqual({ task: at, event: "delivery_out_of_range", detail: { ...C, destination: "X1-DEST" }, giveBack: true });
    // meta#545: the stored rows say whether the ship could leave the delivery point again.
    expect(names(calls)).toEqual(["getSystemWaypoints", "getStoredMarkets"]);
  });

  it("keeps goods aboard when the delivery point is out of range", async () => {
    const { result, calls } = await tick(at, ship({ flightMode: "BURN", held: 2 }));

    expect(result).toEqual({
      task: onward,
      event: "contract_purchase_skipped",
      detail: { ...C, destination: "X1-DEST", reason: "delivery out of range; keeping the goods aboard" },
    });
    // meta#545: the stored rows say whether the ship could leave the delivery point again.
    expect(names(calls)).toEqual(["getSystemWaypoints", "getStoredMarkets"]);
  });
});

describe("contract delivery", () => {
  const at = task({ phase: "CONTRACT_DELIVER" });
  const there = (s: ShipAt = {}) => ship({ at: "X1-DEST", held: 5, ...s });

  it("docks first", async () => {
    const { result, calls } = await tick(at, there({ status: "IN_ORBIT" }));

    expect(result).toEqual({ task: at, event: "contract_dock", detail: ID });
    expect(calls).toEqual([["dock", "SHIP-1"]]);
  });

  it("delivers a trip and ends it, back to the market", async () => {
    const { result, calls } = await tick(at, there());

    expect(result).toEqual({
      task: task({ unitsDelivered: 5, cycleId: null, cycleBeganAt: null }),
      event: "contract_deliver",
      detail: { ...C, tradeSymbol: "IRON_ORE", units: 5, unitsDelivered: 5, unitsRequired: 10 },
      finished: true,
    });
    expect(calls).toEqual([["deliverContract", "C-1", "SHIP-1", "IRON_ORE", 5]]);
  });

  it("delivers the last load and goes on to the fulfil in the same cycle", async () => {
    const { result, calls } = await tick(task({ phase: "CONTRACT_DELIVER", unitsDelivered: 6 }), there());

    expect(result).toEqual({
      task: task({ phase: "CONTRACT_FULFILL", unitsDelivered: 10 }),
      event: "contract_deliver",
      detail: { ...C, tradeSymbol: "IRON_ORE", units: 4, unitsDelivered: 10, unitsRequired: 10 },
      finished: true,
    });
    expect(calls).toEqual([["deliverContract", "C-1", "SHIP-1", "IRON_ORE", 4]]);
  });

  it.each([
    ["nothing is aboard", 0, ship({ at: "X1-DEST" })],
    ["nothing is owed", 10, there()],
  ])("goes back to the market leg when %s", async (_what, unitsDelivered, s) => {
    const { result, calls } = await tick(task({ phase: "CONTRACT_DELIVER", unitsDelivered }), s);

    expect(result).toEqual({
      task: task({ unitsDelivered, cycleId: null, cycleBeganAt: null }),
      event: "contract_deliver_skipped",
      detail: { ...C, tradeSymbol: "IRON_ORE", reason: "cargo hold has none of the contract good" },
    });
    expect(calls).toEqual([]);
  });

  it("goes back to the delivery leg from elsewhere", async () => {
    const { result, calls } = await tick(at, there({ at: "X1-MARKET" }));

    expect(result).toEqual({
      task: task({ phase: "CONTRACT_TRAVEL_TO_DESTINATION" }),
      event: "contract_not_at_target",
      detail: { ...ID, waypoint: "X1-MARKET", target: "X1-DEST", fuelUnits: 1, fuelCredits: 70 },
      observations: { refuel: { distance: 1, fuelCredits: 70 } },
    });
    expect(gameCalls(calls)).toEqual([["refuel", "SHIP-1"]]);
  });
});

describe("contract fulfil", () => {
  const at = task({ phase: "CONTRACT_FULFILL", unitsDelivered: 10 });
  const idle = task({
    taskKind: "mining",
    phase: "TRAVEL_TO_ASTEROID",
    unitsDelivered: 0,
    tradeSymbol: null,
    marketWaypoint: null,
    contractId: null,
    destinationWaypoint: null,
    cycleId: null,
    cycleBeganAt: null,
  });

  it.each([
    ["the payment", { contract: { terms: { payment: { onFulfilled: 19000 } } } }, 19000],
    ["0 for an empty answer", undefined, 0],
  ])("fulfils in one call, records %s and is idle, never a finished cycle", async (_what, answer, payment) => {
    const { result, calls } = await tick(at, ship({ at: "X1-DEST" }), { clients: { fulfillContract: () => Promise.resolve(answer) } });

    expect(result).toStrictEqual({ task: idle, event: "contract_fulfilled", detail: { ...C, payment } });
    expect(calls).toEqual([["fulfillContract", "C-1"]]);
  });
});

describe("a phase of another kind", () => {
  it("throws with no call", async () => {
    await expect(tick(task({ phase: "SELL" }), ship())).rejects.toThrow("contract task cannot advance from phase SELL");
  });
});
