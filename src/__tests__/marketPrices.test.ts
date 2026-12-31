/**
 * @file meta#460: only a market read with prices counts as a refresh. Seam: the scheduler tick against a stub that
 * models navigation-service's stored row (`CachedResourceService.get`): it stores whatever SpaceTraders answered,
 * prices or not, serves it to a signed-in caller for 60 s, serves any age to a read without a token (401 without a
 * row), and `forceRefresh` goes live. `fetches` counts the live ones: at most one per visit.
 */

jest.mock("../gameClients", () => ({
  ...jest.requireActual<object>("../gameClients"),
  createGameClients: () =>
    jest.requireActual<{ delegatingClients: () => unknown }>("../testSupport/pauseHarness").delegatingClients(),
}));

import { UpstreamCallError, type MarketData, type ShipSnapshot } from "../gameClients";
import { DEST, MARKET, Rig, SHIP, T0 } from "../testSupport/pauseHarness";

const OTHER_MARKET = "X1-TEST-B";
/** The market sells FUEL, so a ship there can leave again (meta#456). */
const FUEL = [{ symbol: "FUEL" }];
const PRICED: MarketData = { symbol: MARKET, exchange: FUEL, tradeGoods: [{ symbol: "IRON_ORE", sellPrice: 3, purchasePrice: 5 }] };
const UNPRICED: MarketData = { symbol: MARKET, exchange: FUEL, exports: [{ symbol: "IRON_ORE" }] };
/** SpaceTraders may also answer the list, empty: no prices either. */
const EMPTY: MarketData = { symbol: MARKET, exchange: FUEL, tradeGoods: [] };
const HOUR = 3_600_000;

const rig = new Rig();
let row: { data: MarketData; at: number } | null;
let live: MarketData | "refused";
let fetches: number;

const now = () => rig.clock.now().getTime();
const stored = (): MarketData | null => (row === null ? null : { ...row.data, readAt: new Date(row.at).toISOString() });
const fetchLive = (): Promise<MarketData> => {
  fetches++;
  if (live === "refused") return Promise.reject(new UpstreamCallError("refused", "rejected"));
  row = { data: live, at: now() };
  return Promise.resolve(live);
};

beforeAll(() => rig.start());
afterAll(() => rig.stop());
beforeEach(async () => {
  await rig.reset();
  await rig.pool.query("UPDATE knob SET value = 5000 WHERE name = 'scout.creditsPerRefresh'");
  row = null;
  live = PRICED;
  fetches = 0;
  Object.assign(rig.game.clients, {
    // meta#480: the stored market says when its prices were read; a docked ship takes them under 60 s.
    getStoredMarket: (w: string) => Promise.resolve(w === MARKET ? stored() : null),
    getStoredMarkets: () => Promise.resolve(row === null ? [] : [row.data]),
    getFreshMarket: fetchLive,
  });
  at(MARKET);
});
afterEach(() => rig.close());

const at = (waypointSymbol: string, inventory: ShipSnapshot["cargo"]["inventory"] = []) => {
  rig.game.ship = {
    ...rig.game.ship,
    nav: { ...rig.game.ship.nav, waypointSymbol, status: "DOCKED" },
    cargo: { units: inventory.length, capacity: 10, inventory },
  };
};
const visit = async () => {
  await rig.seed({ taskKind: "scout", phase: "SCOUT_REFRESH", asteroidWaypoint: MARKET });
  expect((await rig.arm()).status).toBe(200);
  await rig.tick();
};
const sellStep = async () => {
  at(MARKET, [{ symbol: "IRON_ORE", units: 3 }]);
  await rig.seed({ taskKind: "mining", phase: "SELL", asteroidWaypoint: "X1-TEST-BELT", marketWaypoint: MARKET, tradeSymbol: "IRON_ORE" });
  expect((await rig.arm()).status).toBe(200);
  await rig.tick();
};
const refreshed = async () =>
  (await rig.pool.query<{ waypoint: string }>("SELECT waypoint FROM market_intel WHERE waypoint = $1", [MARKET])).rows.length === 1;
const task = async () => rig.one(SHIP);
const failures = async () => (await rig.tasks().getOrCreate(SHIP)).failureCount;

describe("a docked ship's market read (meta#460)", () => {
  it("forces a read when the stored row has no prices, and records what it got", async () => {
    row = { data: UNPRICED, at: now() };
    await visit();

    expect(fetches).toBe(1);
    expect(await refreshed()).toBe(true);
    expect((await rig.events("scout_market_refresh"))[0].detail.tradeGoodsCount).toBe(1);
  });

  it("keeps the 60 s cache when the stored row has prices", async () => {
    row = { data: PRICED, at: now() };
    await visit();

    expect(fetches).toBe(0);
    expect(await refreshed()).toBe(true);
  });

  it.each([
    ["no stored row", () => null],
    ["an old priced row", () => ({ data: PRICED, at: now() - HOUR })],
  ])("with %s and no prices from the game: one live read, nothing recorded, the task ends", async (_name, stored) => {
    row = stored();
    live = UNPRICED;
    await visit();

    expect(fetches).toBe(1);
    expect(await refreshed()).toBe(false);
    expect((await task()).asteroidWaypoint).toBeNull();
    expect(await failures()).toBe(0);
  });

  it("takes an empty list of goods for no prices, in the answer and in the stored row", async () => {
    row = { data: EMPTY, at: now() };
    live = EMPTY;
    await visit();

    expect(fetches).toBe(1); // forced past the stored row
    expect(await refreshed()).toBe(false);
    await rig.tick();
    expect((await task()).asteroidWaypoint).toBeNull(); // held
  });

  it("holds a price-less market for an hour, then ages it from the attempt", async () => {
    live = UNPRICED;
    await visit();
    await rig.tick();
    expect((await task()).asteroidWaypoint).toBeNull(); // the only market, never priced, and held

    rig.clock.advance(HOUR - 1000);
    await rig.tick();
    expect((await task()).asteroidWaypoint).toBeNull();

    rig.clock.advance(1000);
    rig.game.clients.getSystemWaypoints = () =>
      Promise.resolve([MARKET, OTHER_MARKET].map((symbol) => ({ symbol, type: "PLANET", x: 0, y: 0, traits: [{ symbol: "MARKETPLACE" }] })));
    // Priced 3 h before the start, so 4 h old now: older than the attempt, younger than "never seen".
    await rig.pool.query("INSERT INTO market_intel (waypoint, last_refreshed_at) VALUES ($1, $2)", [OTHER_MARKET, new Date(T0.getTime() - 3 * HOUR)]);
    await rig.tick();

    expect((await task()).asteroidWaypoint).toBe(OTHER_MARKET);
  });

  it("chooses a price-less market again once the hour is over", async () => {
    live = UNPRICED;
    await visit();
    rig.clock.advance(HOUR);
    await rig.tick();

    expect((await task()).asteroidWaypoint).toBe(MARKET);
  });

  it("counts a forced read that fails like any failing market read", async () => {
    row = { data: UNPRICED, at: now() };
    live = "refused";
    await visit();

    expect(fetches).toBe(1);
    expect(await failures()).toBe(1);
    expect(await refreshed()).toBe(false);
  });

  it("forces nothing and holds nothing for a ship docked somewhere else", async () => {
    row = { data: UNPRICED, at: now() };
    at(DEST);
    await visit();

    expect(fetches).toBe(0);
    expect(await refreshed()).toBe(false);
    await rig.tick();
    expect((await task()).asteroidWaypoint).toBe(MARKET);
  });

  it("mining sells after a forced read", async () => {
    row = { data: UNPRICED, at: now() };
    await sellStep();

    expect(fetches).toBe(1);
    expect(rig.game.count("sell")).toBe(1);
    expect(await refreshed()).toBe(true);
  });

  it("mining takes an empty list of goods for no prices", async () => {
    row = { data: EMPTY, at: now() };
    live = EMPTY;
    await sellStep();

    expect(fetches).toBe(1);
    expect(await refreshed()).toBe(false);
  });

  it("mining records nothing without prices and waits at the market (meta#532)", async () => {
    live = UNPRICED;
    await sellStep();

    expect(fetches).toBe(1);
    expect(rig.game.count("sell")).toBe(0);
    expect(await refreshed()).toBe(false);
    expect((await task()).phase).toBe("SELL");
  });
});
