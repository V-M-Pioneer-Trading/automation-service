import { AnomalyChecker } from "../anomaly";
import { AutopilotState } from "../autopilotState";
import { EventLog } from "../eventLog";
import { KnobRepo, type KnobValues } from "../knobs";
import { MarketIntelRepo } from "../marketIntelRepo";
import { MetricsRepo } from "../metrics";
import type { ShipTask } from "../shipTaskRepo";
import { FakeClock } from "../testSupport/fakeClock";
import { BELT, MARKET, Rig, SHIP, T0 } from "../testSupport/pauseHarness";

jest.mock("../gameClients", () => ({
  ...jest.requireActual<object>("../gameClients"),
  createGameClients: () => jest.requireActual<{ delegatingClients: () => unknown }>("../testSupport/pauseHarness").delegatingClients(),
}));

/** meta#393: the sell market is picked by what the cycle then earns per hour, not by price alone. */

const FAR = "X1-TEST-FAR";
const HOUR = 3_600_000;

describe("the sell market tick (meta#393)", () => {
  const rig = new Rig();
  beforeAll(() => rig.start());
  afterAll(() => rig.stop());
  beforeEach(() => rig.reset());
  afterEach(() => rig.close());

  /** A full hold of one good aboard a ship at `MARKET` (x 0), and buyers on the x axis. */
  const world = (buyers: { symbol: string; x: number; price: number }[], fuel = { current: 100, capacity: 100 }) => {
    const { game } = rig;
    game.ship.fuel = fuel;
    game.ship.cargo = { units: 1, capacity: 1, inventory: [{ symbol: "IRON_ORE", units: 1 }] };
    Object.assign(game.clients, {
      getSystemWaypoints: () => {
        game.calls.push("getSystemWaypoints");
        const at = buyers.map((b) => ({ symbol: b.symbol, type: "PLANET", x: b.x, y: 0, traits: [{ symbol: "MARKETPLACE" }] }));
        const here = buyers.some((b) => b.symbol === MARKET) ? [] : [{ symbol: MARKET, type: "PLANET", x: 0, y: 0, traits: [] }];
        return Promise.resolve([...at, ...here]);
      },
      getMarket: (waypoint: string) => {
        game.calls.push(`getMarket ${waypoint}`);
        const price = buyers.find((b) => b.symbol === waypoint)?.price ?? 0;
        return Promise.resolve({ symbol: waypoint, tradeGoods: [{ symbol: "IRON_ORE", sellPrice: price, purchasePrice: price }] });
      },
    });
  };

  const selecting = async (fields: { cycleStartedAt?: Date; cycleRevenue?: number } = {}) => {
    await rig.arm();
    await rig.seed({ phase: "TRAVEL_TO_MARKET", asteroidWaypoint: BELT, tradeSymbol: "IRON_ORE", ...fields });
  };
  /** The per-ship anomaly checks, an hour on, as the live autopilot would run them. */
  const shipChecks = (task: ShipTask, knobs: KnobValues) => {
    const state = new AutopilotState();
    state.arm("live");
    const later = new FakeClock(new Date(rig.clock.now().getTime() + HOUR));
    const checker = new AnomalyChecker(later, state, new MarketIntelRepo(rig.pool, later), new EventLog(rig.pool, later), new MetricsRepo(rig.pool, later));
    return checker.runShipChecks(SHIP, task, knobs);
  };
  const selected = async () => (await rig.events("mining_market_selected")).at(0)?.detail;

  it("makes the same game calls as before", async () => {
    world([{ symbol: MARKET, x: 0, price: 100 }, { symbol: FAR, x: 30, price: 500 }]);
    await selecting();
    rig.game.calls.length = 0;
    await rig.tick();
    expect(rig.game.calls).toEqual(["getShips", "getSystemWaypoints", `getMarket ${MARKET}`, `getMarket ${FAR}`]);
    expect(await selected()).toBeDefined();
  });

  const NEAR = { symbol: MARKET, x: 0, price: 100 };

  // Speed 30/h and dock time 0.1 h are the knob defaults; an unmeasured fuel rate is 1 and its price 5.
  it.each<[string, number, string]>([
    ["the near one when the fuel and time to the far one cost more than the difference", 120, MARKET],
    ["the far one when it pays for the fuel and time", 2000, FAR],
  ])("picks %s", async (_name, farPrice, market) => {
    world([NEAR, { symbol: FAR, x: 30, price: farPrice }]);
    await selecting();
    await rig.tick();
    expect(await selected()).toMatchObject({ market });
  });

  it("flies to the dear market when the hour already spent mining outweighs the extra flight, and records the numbers", async () => {
    world([NEAR, { symbol: FAR, x: 30, price: 500 }], { current: 0, capacity: 0 });
    await selecting({ cycleStartedAt: new Date(T0.getTime() - HOUR) });
    await rig.tick();
    const detail = await selected();
    expect(detail).toMatchObject({
      market: FAR,
      tradeSymbol: "IRON_ORE",
      unitPrice: 500,
      units: 1,
      distance: 30,
      fuelUnits: 0,
      fuelCost: 0,
      fuelRateSource: "assumed",
      marketsChecked: [MARKET, FAR],
    });
    expect(detail?.hours).toBeCloseTo(2.1);
    expect(detail?.creditsPerHour).toBeCloseTo(500 / 2.1);
  });

  it("sells here when the cycle already sold, so the flight would lower what it earns per hour", async () => {
    world([NEAR, { symbol: FAR, x: 30, price: 500 }], { current: 0, capacity: 0 });
    await selecting({ cycleStartedAt: new Date(T0.getTime() - HOUR), cycleRevenue: 5000 });
    await rig.tick();
    const detail = await selected();
    expect(detail).toMatchObject({ market: MARKET });
    expect(detail?.creditsPerHour).toBeCloseTo(5100 / 1.1);
  });

  it("waits without a flight while every buyer is out of fuel range, logs it once, and lets ship_idle fire", async () => {
    world([{ symbol: FAR, x: 30, price: 500 }], { current: 29, capacity: 100 });
    await selecting();
    const before = await rig.tasks().get(SHIP);
    rig.clock.advance(60_000);
    await rig.tick(3);
    expect(rig.game.dispatches().filter((c) => !c.startsWith("getMarket"))).toEqual([]);
    expect((await rig.events("mining_no_market_found")).map((e) => e.detail)).toEqual([
      { shipSymbol: SHIP, tradeSymbol: "IRON_ORE", outOfRange: 1 },
    ]);
    expect(await rig.tasks().get(SHIP)).toEqual(before); // untouched, so the idle clock keeps running
    const idle = shipChecks(await rig.tasks().getOrCreate(SHIP), await new KnobRepo(rig.pool).getValues());
    expect(idle.map((a) => a.type)).toContain("ship_idle");
  });

  it("logs the wait again when the ship is stuck again after getting further", async () => {
    world([{ symbol: FAR, x: 30, price: 500 }], { current: 29, capacity: 100 });
    await selecting();
    await rig.tick(2);
    rig.game.ship.fuel.current = 30;
    await rig.tick();
    expect(await selected()).toMatchObject({ market: FAR, fuelUnits: 30, fuelCost: 150 });
    rig.game.ship.fuel.current = 29;
    await rig.seed({ phase: "TRAVEL_TO_MARKET", marketWaypoint: null });
    await rig.tick(2);
    expect(await rig.events("mining_no_market_found")).toHaveLength(2);
  });
});
