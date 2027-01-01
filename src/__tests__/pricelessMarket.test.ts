/**
 * @file meta#532: a ship docked at a market that answers without prices waits there; it does not pick it again and
 * again. Through the scheduler, over a fake navigation-service whose live reads store what the game answered.
 */

import { AnomalyChecker } from "../anomaly";
import { AutopilotState } from "../autopilotState";
import { EventLog } from "../eventLog";
import { ShipTaskRepo } from "../shipTaskRepo";
import type { MarketData } from "../gameClients";
import { KnobRepo } from "../knobs";
import { MarketIntelRepo } from "../marketIntelRepo";
import { Rig, SHIP } from "../testSupport/pauseHarness";

jest.mock("../gameClients", () => ({
  ...jest.requireActual<object>("../gameClients"),
  createGameClients: () => jest.requireActual<{ delegatingClients: () => unknown }>("../testSupport/pauseHarness").delegatingClients(),
}));

const H57 = "X1-TEST-H57";
const B7 = "X1-TEST-B7";
const ORE = [{ symbol: "IRON_ORE" }];
const PRICED = [{ symbol: "IRON_ORE", sellPrice: 70, purchasePrice: 80 }];
const STEP_MS = 5000;
const TICKS = 60;

describe("a docked market without prices (meta#532)", () => {
  const rig = new Rig();
  beforeAll(() => rig.start());
  afterAll(() => rig.stop());
  beforeEach(() => rig.reset());
  afterEach(() => rig.close());

  let rows: Record<string, MarketData>;
  /** What the game answers about prices where the ship is. */
  let gamePrices: MarketData["tradeGoods"];

  const world = async (listers: string[]) => {
    const { game } = rig;
    gamePrices = undefined;
    rows = Object.fromEntries(listers.map((symbol) => [symbol, { symbol, exchange: [{ symbol: "FUEL" }], imports: ORE }]));
    game.ship.nav = { ...game.ship.nav, waypointSymbol: H57, status: "DOCKED" };
    game.ship.cargo = { units: 10, capacity: 20, inventory: [{ symbol: "IRON_ORE", units: 10 }] };
    const read = (kind: string, symbol: string) => {
      game.calls.push(`${kind} ${symbol}`);
      if (game.ship.nav.waypointSymbol === symbol) rows[symbol] = { ...rows[symbol], tradeGoods: gamePrices };
      return Promise.resolve(rows[symbol]);
    };
    Object.assign(game.clients, {
      getSystemWaypoints: () =>
        Promise.resolve(listers.map((symbol, i) => ({ symbol, type: "PLANET", x: i * 20, y: 0, traits: [{ symbol: "MARKETPLACE" }] }))),
      getStoredMarket: (symbol: string) => Promise.resolve(rows[symbol] ?? null),
      getStoredMarkets: () => Promise.resolve(Object.values(rows)),
      getFreshMarket: (symbol: string) => read("getFreshMarket", symbol),
    });
    await rig.arm();
    await rig.seed({ taskKind: "mining", phase: "TRAVEL_TO_MARKET", asteroidWaypoint: "X1-TEST-BELT", tradeSymbol: "IRON_ORE" });
  };

  const run = async (ticks: number) => {
    for (let i = 0; i < ticks; i++) {
      await rig.tick();
      rig.clock.advance(STEP_MS);
    }
  };
  const liveReads = () => rig.game.calls.filter((c) => c.startsWith("getFreshMarket ")).length;
  const count = async (type: string) => (await rig.events(type)).length;

  it.each([
    ["one lister", [H57]],
    ["two listers", [H57, B7]],
  ])("with %s: one live read per wait, one event, no flight, and ship_idle", async (_name, listers) => {
    await world(listers);
    await run(TICKS);
    expect(liveReads()).toBe(1);
    await run(120); // one more wait of ten minutes
    expect(liveReads()).toBeLessThanOrEqual(2);
    expect(await count("mining_no_market_found")).toBe(1);
    expect(await count("mining_market_reselect")).toBe(0);
    expect(rig.game.count("navigate")).toBe(0);
    expect((await rig.one(SHIP)).phase).toBe("SELL");
    const state = new AutopilotState();
    state.arm("live");
    const checker = new AnomalyChecker(rig.clock, state, new MarketIntelRepo(rig.pool, rig.clock), new EventLog(rig.pool, rig.clock), null, new ShipTaskRepo(rig.pool, rig.clock));
    const task = await rig.tasks().getOrCreate(SHIP);
    const found = checker.runShipChecks(SHIP, task, await new KnobRepo(rig.pool).getValues(), rig.game.ship);
    expect(found.map((a) => a.type)).toContain("ship_idle");
  });

  it("sells once prices are back, after the wait", async () => {
    await world([H57]);
    await run(10);
    gamePrices = PRICED;
    await run(130);
    expect(rig.game.count("sell")).toBeGreaterThan(0);
  });

  it("stalls on a priced row that lists the good without a price for it", async () => {
    await world([H57]);
    gamePrices = [{ symbol: "COPPER_ORE", sellPrice: 1, purchasePrice: 2 }];
    rows[H57] = { ...rows[H57], tradeGoods: gamePrices };
    await run(TICKS);
    expect(liveReads()).toBeLessThanOrEqual(1);
    expect(await count("mining_no_market_found")).toBe(1);
  });
});
