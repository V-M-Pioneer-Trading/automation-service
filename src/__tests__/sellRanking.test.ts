import type { ShipSnapshot } from "../gameClients";
import { advanceMiningTask, startMiningTask } from "../miningTask";
import type { ShipTask } from "../shipTaskRepo";
import { fakeGameClients } from "../testSupport/fakeGameClients";
import { BELT, T0 } from "../testSupport/pauseHarness";

/** meta#393: which buyer the sell leg picks, through `advanceMiningTask`. Speed 10/h, no dock time, 2 credits per fuel. */

const model = { speedUnitsPerHour: 10, fuelCreditsPerUnitDistance: 2, overheadHours: 0, fuelPerDistance: 1, fuelRateSource: "ship" as const };

interface Buyer {
  symbol: string;
  x: number;
  price: number;
  good?: string;
}

const pick = async (
  buyers: Buyer[],
  { fuel = { current: 100, capacity: 100 }, cargo = [{ symbol: "IRON_ORE", units: 10 }] } = {}
) => {
  const ship: ShipSnapshot = {
    symbol: "MINING-1",
    nav: { systemSymbol: "X1-TEST", waypointSymbol: BELT, status: "IN_ORBIT", route: { arrival: T0.toISOString() } },
    cooldown: { expiration: null },
    fuel,
    cargo: { units: cargo.reduce((n, c) => n + c.units, 0), capacity: 40, inventory: cargo },
  };
  const waypoint = (symbol: string, x: number, traits: { symbol: string }[]) => ({ symbol, type: "PLANET", x, y: 0, traits });
  const clients = fakeGameClients({
    getSystemWaypoints: () =>
      Promise.resolve([waypoint(BELT, 0, []), ...buyers.map((b) => waypoint(b.symbol, b.x, [{ symbol: "MARKETPLACE" }]))]),
    getStoredMarket: (symbol: string) => {
      const b = buyers.find((m) => m.symbol === symbol);
      return Promise.resolve({ symbol, tradeGoods: [{ symbol: b?.good ?? "IRON_ORE", sellPrice: b?.price ?? 0, purchasePrice: 0 }] });
    },
  });
  const result = await advanceMiningTask({
    task: {
      ...startMiningTask({ shipSymbol: "MINING-1" } as ShipTask, BELT),
      phase: "TRAVEL_TO_MARKET",
      tradeSymbol: "IRON_ORE",
    },
    ship,
    clients,
    clock: { now: () => T0 },
    sellModel: () => Promise.resolve(model),
  });
  return { market: result?.task.marketWaypoint, event: result?.event, detail: result?.detail, stalled: result?.stalled };
};

describe("the sell ranking (meta#393)", () => {
  it("reaches a buyer that takes exactly the fuel aboard, and not one that takes one more", async () => {
    const got = await pick(
      [{ symbol: "AT", x: 50, price: 100 }, { symbol: "PAST", x: 51, price: 100_000 }],
      { fuel: { current: 50, capacity: 100 } }
    );
    expect(got.market).toBe("AT");
    expect(got.detail).toMatchObject({ fuelUnits: 50, fuelCost: 100, fuelRateSource: "ship" });
  });

  it("charges one fuel to another waypoint on the ship's own coordinates", async () => {
    const got = await pick([{ symbol: "MOON", x: 0, price: 100 }]);
    expect(got.detail).toMatchObject({ market: "MOON", distance: 0, fuelUnits: 1, fuelCost: 2 });
    expect(got.detail?.hours).toBeCloseTo(1 / 3600); // floored at one second
  });

  it("reaches every buyer at no fuel without a tank", async () => {
    const got = await pick([{ symbol: "FAR", x: 5000, price: 100 }], { fuel: { current: 0, capacity: 0 } });
    expect(got.detail).toMatchObject({ market: "FAR", fuelUnits: 0, fuelCost: 0 });
  });

  it("counts no hours before the leg when no cycle start is recorded", async () => {
    const got = await pick([{ symbol: "A", x: 10, price: 100 }]);
    expect(got.detail?.hours).toBeCloseTo(1);
    expect(got.detail?.creditsPerHour).toBeCloseTo(980);
  });

  it("takes the cheapest flight with an empty hold", async () => {
    const got = await pick([{ symbol: "FAR", x: 40, price: 900 }, { symbol: "NEAR", x: 10, price: 100 }], { cargo: [] });
    expect(got.detail).toMatchObject({ market: "NEAR", units: 0 });
  });

  // Both lose: A by 10 in 1 h, B by 20 in 5 h. Per hour B would look better.
  it("takes the highest amount, not the highest rate, when no buyer pays for its fuel", async () => {
    const got = await pick([{ symbol: "A", x: 10, price: 1 }, { symbol: "B", x: 50, price: 8 }]);
    expect(got.market).toBe("A");
  });

  it("values each buyer by the units held of the good it shops for", async () => {
    const got = await pick([{ symbol: "A", x: 10, price: 100 }, { symbol: "COPPER", x: 1, price: 9000, good: "COPPER_ORE" }], {
      cargo: [{ symbol: "IRON_ORE", units: 3 }, { symbol: "COPPER_ORE", units: 7 }],
    });
    expect(got.detail).toMatchObject({ market: "A", tradeSymbol: "IRON_ORE", units: 3, unitPrice: 100 });
  });

  it.each<[string, Buyer[], number]>([
    ["no market buys the good", [{ symbol: "A", x: 10, price: 100, good: "COPPER_ORE" }], 0],
    ["every buyer is out of range", [{ symbol: "A", x: 101, price: 100 }, { symbol: "B", x: 200, price: 100 }], 2],
  ])("stalls when %s", async (_name, buyers, outOfRange) => {
    const got = await pick(buyers);
    expect(got).toMatchObject({ event: "mining_no_market_found", stalled: true, market: null });
    expect(got.detail).toEqual({ shipSymbol: "MINING-1", tradeSymbol: "IRON_ORE", outOfRange });
  });
});
