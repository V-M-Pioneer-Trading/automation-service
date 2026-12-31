/**
 * @file meta#480 over the scheduler tick: game requests per scout visit, mining cycle and contract do not go up, and
 * what happens while market-service fails. Seam: the scheduler tick
 * over a fake market store that counts the live reads. The numbers were measured before the change too, with the
 * per-waypoint reads of then, and were the same.
 */

jest.mock("../gameClients", () => ({
  ...jest.requireActual<object>("../gameClients"),
  createGameClients: () => jest.requireActual<{ delegatingClients: () => unknown }>("../testSupport/pauseHarness").delegatingClients(),
}));

import { UpstreamCallError, type MarketData, type ShipSnapshot } from "../gameClients";
import { contractOf, DEST, MARKET, Rig } from "../testSupport/pauseHarness";

const B = "X1-TEST-B";
const C = "X1-TEST-C";
const ORES = ["IRON_ORE", "COPPER_ORE", "ALUMINUM_ORE"];
const GOODS = ORES.map((symbol) => ({ symbol, sellPrice: 70, purchasePrice: 80, tradeVolume: 100 }));
const HOUR = 3_600_000;

const rig = new Rig();
beforeAll(() => rig.start());
afterAll(() => rig.stop());
beforeEach(() => rig.reset());
afterEach(() => rig.close());

/** One stored row a market; `readAt` is when its prices were read. */
let rows: Map<string, Row>;
let gameCalls: number;

const now = () => rig.clock.now().getTime();
interface Row { data: MarketData; readAt: number }
const marketOf = ({ data, readAt }: Row): MarketData => ({ ...data, readAt: new Date(readAt).toISOString() });
const stored = (symbol: string): MarketData | null => {
  const row = rows.get(symbol);
  return row === undefined ? null : marketOf(row);
};
const live = (symbol: string): Promise<MarketData> => {
  gameCalls++;
  const here = rig.game.ship.nav.waypointSymbol === symbol;
  const old = rows.get(symbol);
  const data: MarketData = { symbol, exchange: [{ symbol: "FUEL" }], tradeGoods: here ? GOODS : old?.data.tradeGoods };
  const row = { data, readAt: here ? now() : (old?.readAt ?? now()) };
  rows.set(symbol, row);
  return Promise.resolve(marketOf(row));
};
const row = (symbol: string, age: number, priced = true) =>
  rows.set(symbol, { data: { symbol, exchange: [{ symbol: "FUEL" }], tradeGoods: priced ? GOODS : undefined }, readAt: now() - age });

beforeEach(() => {
  rows = new Map();
  gameCalls = 0;
  Object.assign(rig.game.clients, {
    getStoredMarket: (w: string) => Promise.resolve(stored(w)),
    getStoredMarkets: () => Promise.resolve([...rows.values()].map(marketOf)),
    getFreshMarket: live,
    getSystemWaypoints: () =>
      Promise.resolve([MARKET, B, C].map((symbol, i) => ({ symbol, type: "PLANET", x: i * 10, y: 0, traits: [{ symbol: "MARKETPLACE" }] }))),
  });
});

const dock = (inventory: ShipSnapshot["cargo"]["inventory"] = []) => {
  rig.game.ship = {
    ...rig.game.ship,
    nav: { ...rig.game.ship.nav, waypointSymbol: MARKET, status: "DOCKED" },
    cargo: { units: inventory.reduce((n, i) => n + i.units, 0), capacity: 30, inventory },
  };
};

describe("game calls (meta#480)", () => {
  it.each([
    ["stored prices an hour old", () => row(MARKET, HOUR), 1],
    ["stored prices just read", () => row(MARKET, 1000), 0],
    ["a stored row without prices", () => row(MARKET, 1000, false), 1],
    ["nothing stored", () => undefined, 1],
  ])("a scout visit with %s", async (_name, seed, expected) => {
    seed();
    dock();
    await rig.seed({ taskKind: "scout", phase: "SCOUT_REFRESH", asteroidWaypoint: MARKET });
    await rig.arm();
    await rig.tick();

    expect(await rig.events("scout_market_refresh")).toHaveLength(1);
    expect(gameCalls).toBe(expected);
  });

  it("a mining cycle's sales of three goods: one live read", async () => {
    row(MARKET, HOUR);
    dock(ORES.map((symbol) => ({ symbol, units: 3 })));
    rig.game.clients.sell = ((_ship: string, good: string) => {
      rig.game.calls.push("sell");
      const { inventory } = rig.game.ship.cargo;
      dock(inventory.filter((i) => i.symbol !== good));
      return Promise.resolve({ data: { transaction: { totalPrice: 210 } } });
    });
    await rig.seed({ taskKind: "mining", phase: "SELL", asteroidWaypoint: "X1-TEST-BELT", marketWaypoint: MARKET, tradeSymbol: "IRON_ORE" });
    await rig.arm();
    for (let i = 0; i < 3; i++) {
      await rig.tick();
      rig.clock.advance(5000);
    }

    expect(rig.game.count("sell")).toBe(3);
    expect(gameCalls).toBe(1);
  });

  it.each([
    ["all markets stored", [MARKET, B, C], 0],
    ["one market never read", [MARKET, B], 1],
  ])("a new contract with %s", async (_name, seeded, expected) => {
    for (const symbol of seeded) row(symbol, HOUR);
    rig.game.offered = [contractOf("c-1")];
    await rig.arm();
    await rig.tick();

    expect(await rig.events("contract_evaluated")).toHaveLength(1);
    expect(gameCalls).toBe(expected);
  });
});

describe("market-service failing (meta#480)", () => {
  const down = () => Promise.reject(new UpstreamCallError("down", "unavailable"));
  const failing = () => Object.assign(rig.game.clients, { getStoredMarkets: down, getStoredMarket: down, getFreshMarket: down });

  it("plans nothing and accepts nothing, with one error a tick, as for a failed waypoint read", async () => {
    failing();
    rig.game.offered = [contractOf("c-1")];
    await rig.arm();
    await rig.tick(3);

    expect((await rig.one()).asteroidWaypoint).toBeNull();
    expect(rig.game.count("acceptContract")).toBe(0);
    expect(await rig.events("contract_evaluated")).toHaveLength(0);
    expect(await rig.events("contract_discovery_error")).toHaveLength(0);
    expect(await rig.events("mining_tick_error")).toHaveLength(3);
  });

  it("lets a flight the fuel aboard covers go on", async () => {
    failing();
    dock();
    rig.game.ship.nav = { ...rig.game.ship.nav, status: "IN_ORBIT" };
    await rig.seed({ taskKind: "scout", phase: "SCOUT_TRAVEL", asteroidWaypoint: B });
    await rig.arm();
    await rig.tick();

    expect(rig.game.count("navigate")).toBe(1);
  });

  it("with nothing stored yet assigns as today: an unread market is a place to scout", async () => {
    await rig.pool.query("UPDATE knob SET value = 5000 WHERE name = 'scout.creditsPerRefresh'");
    await rig.arm();
    await rig.tick();

    expect(await rig.events("mining_tick_error")).toHaveLength(0);
    expect((await rig.one()).taskKind).toBe("scout");
  });

  it("logs when the price a contract was judged on was read", async () => {
    rig.game.clients.getSystemWaypoints = () =>
      Promise.resolve([MARKET, DEST].map((symbol, i) => ({ symbol, type: "PLANET", x: i * 10, y: 0, traits: [{ symbol: "MARKETPLACE" }] })));
    for (const symbol of [MARKET, B, C]) row(symbol, HOUR);
    rig.game.offered = [contractOf("c-1")];
    await rig.arm();
    await rig.tick();

    const [evaluated] = await rig.events("contract_evaluated");
    expect(evaluated.detail).toMatchObject({ destinationWaypoint: DEST, procurementMarket: MARKET });
    expect(evaluated.detail.procurementPriceReadAt).toBe(new Date(now() - HOUR).toISOString());
  });
});
