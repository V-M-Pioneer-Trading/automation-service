import { AnomalyChecker } from "../anomaly";
import { AutopilotState } from "../autopilotState";
import { UpstreamCallError } from "../gameClients";
import { EventLog } from "../eventLog";
import { ShipTaskRepo } from "../shipTaskRepo";
import { KnobRepo, type KnobValues } from "../knobs";
import { MarketIntelRepo } from "../marketIntelRepo";
import { STALLED_REPICK_WAIT_MS } from "../scheduler";
import type { ShipTask } from "../shipTaskRepo";
import { FakeClock } from "../testSupport/fakeClock";
import { BELT, MARKET, Rig, SHIP, T0 } from "../testSupport/pauseHarness";
import { fuelAtFive } from "../testSupport/resetDatabase";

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
  beforeEach(async () => {
    await rig.reset();
    await fuelAtFive(rig.pool);
  });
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
        // The field a new task flies to (meta#457: travel reads its position).
        return Promise.resolve([...at, ...here, { symbol: BELT, type: "PLANET", x: 10, y: 0, traits: [] }]);
      },
      getStoredMarkets: () => {
        game.calls.push("getStoredMarkets");
        return Promise.resolve(buyers.map((b) => ({ symbol: b.symbol, tradeGoods: [{ symbol: "IRON_ORE", sellPrice: b.price, purchasePrice: b.price }] })));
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
    const checker = new AnomalyChecker(later, state, new MarketIntelRepo(rig.pool, later), new EventLog(rig.pool, later), null, new ShipTaskRepo(rig.pool, later));
    return checker.runShipChecks(SHIP, task, knobs);
  };
  const selected = async () => (await rig.events("mining_market_selected")).at(0)?.detail;

  it("makes the same game calls as before", async () => {
    world([{ symbol: MARKET, x: 0, price: 100 }, { symbol: FAR, x: 30, price: 500 }]);
    await selecting();
    // Nor does the rule that asks for a contract read anything (meta#511).
    await rig.pool.query("UPDATE knob SET value = 0 WHERE name = 'contract.taskWeight'");
    rig.game.calls.length = 0;
    await rig.tick();
    expect(rig.game.calls).toEqual(["getShips", "getSystemWaypoints", "getStoredMarkets"]);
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
    expect(rig.game.dispatches().filter((c) => !c.startsWith("getStoredMarket"))).toEqual([]);
    expect((await rig.events("mining_no_market_found")).map((e) => e.detail)).toEqual([
      { shipSymbol: SHIP, tradeSymbol: "IRON_ORE", outOfRange: 1 },
    ]);
    // Only the cycle identity is new (meta#476): updated_at stands, so the idle clock keeps running.
    expect(await rig.tasks().get(SHIP)).toEqual({ ...before, cycleId: expect.any(String) as string, cycleBeganAt: expect.any(Date) as Date });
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

  /** Meta#393 fix 1: a stalled ship picks again only after a wait, so it does not read the markets every tick (meta#480: one read a pick). */
  describe("a stalled ship", () => {
    const reads = () => rig.game.calls.filter((c) => c.startsWith("getStoredMarket")).length;
    const step = async (ticks = 1) => {
      for (let i = 0; i < ticks; i++) {
        await rig.tick();
        rig.clock.advance(5000);
      }
    };
    const many = Array.from({ length: 25 }, (_, i) => ({ symbol: `X1-TEST-M${String(i)}`, x: 30 + i, price: 500 }));

    it.each([
      ["every buyer is out of range", "IRON_ORE"],
      ["nothing buys the good", "COPPER_ORE"],
    ])("reads 25 markets, one read, once per wait while %s", async (_name, sold) => {
      world(many, { current: 29, capacity: 100 });
      const priced = rig.game.clients.getStoredMarkets;
      rig.game.clients.getStoredMarkets = async (system) =>
        (await priced(system)).map((market) => ({ ...market, tradeGoods: [{ symbol: sold, sellPrice: 500, purchasePrice: 500 }] }));
      await selecting();
      await step(STALLED_REPICK_WAIT_MS / 5000);
      expect(reads()).toBe(1);
      expect(rig.game.count("navigate")).toBe(0);
      await step();
      expect(reads()).toBe(2);
      expect(await rig.events("mining_no_market_found")).toHaveLength(1);
    });

    const stalled = async () => {
      world([{ symbol: FAR, x: 30, price: 500 }], { current: 29, capacity: 100 });
      await selecting();
      await step(2);
      expect(reads()).toBe(1);
    };

    it.each<[string, () => unknown]>([
      ["the fuel aboard changed", () => (rig.game.ship.fuel.current = 28)],
      ["the ship is elsewhere", () => (rig.game.ship.nav.waypointSymbol = FAR)],
      ["the cargo changed", () => (rig.game.ship.cargo = { units: 2, capacity: 2, inventory: [{ symbol: "IRON_ORE", units: 2 }] })],
      // meta#545: not DRIFT, whose flight costs 1 and so reaches the buyer.
      ["the flight mode changed", () => (rig.game.ship.nav.flightMode = "STEALTH")],
      ["the task row was written again", () => rig.seed({})],
    ])("picks again on the next tick when %s", async (_name, change) => {
      await stalled();
      await change();
      await step(2);
      expect(reads()).toBe(2);
    });

    it("flies as soon as it has the fuel", async () => {
      await stalled();
      rig.game.ship.fuel.current = 30;
      await step();
      expect(await selected()).toMatchObject({ market: FAR });
    });

    it("does not repeat a market read that failed on a re-pick before the wait has passed", async () => {
      await stalled();
      let attempts = 0;
      rig.game.clients.getStoredMarkets = () => {
        attempts++;
        return Promise.reject(new Error("navigation-service down"));
      };
      rig.game.ship.fuel.current = 28;
      await step(STALLED_REPICK_WAIT_MS / 5000);
      expect(attempts).toBe(1);
      await step();
      expect(attempts).toBe(2);
    });

    /** The row is rewritten as a new task: an empty hold, and a flight to the field as its first step. */
    const newTask = async () => {
      rig.game.ship.cargo = { units: 0, capacity: 1, inventory: [] };
      rig.game.ship.fuel.current = 100; // enough for the field and on to a refuel point (meta#456)
      rig.game.clients.getStoredMarkets = () => Promise.resolve([{ symbol: FAR, exchange: [{ symbol: "FUEL" }] }]); // one, the sell pick reads the same rows
      await rig.seed({ phase: "TRAVEL_TO_ASTEROID", tradeSymbol: null });
    };

    it("does not hold back a new task whose first flight fails", async () => {
      await stalled();
      let attempts = 0;
      rig.game.clients.navigate = () => {
        attempts++;
        return Promise.reject(new UpstreamCallError("fleet-service down", "unavailable"));
      };
      await newTask();
      await step(3);
      expect(attempts).toBe(3);
    });

    it("does not hold back a new task given in flight, once the ship lands", async () => {
      await stalled();
      rig.game.ship.nav.status = "IN_TRANSIT";
      await newTask();
      await step(2);
      expect(rig.game.count("navigate")).toBe(0);
      rig.game.ship.nav.status = "IN_ORBIT";
      await step();
      expect(rig.game.count("navigate")).toBe(1);
    });
  });
});
