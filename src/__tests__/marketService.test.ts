/**
 * @file meta#480: the autopilot reads and refreshes markets through market-service. Seams: the game clients over HTTP,
 * `configFromEnv`, `storedRefuelPoints` and `readMarketHere`.
 */

import { configFromEnv } from "../config";
import { createGameClients, UpstreamCallError, type MarketData, type ShipSnapshot } from "../gameClients";
import { storedRefuelPoints } from "../refuelPoints";
import { readMarketHere, type TaskContext } from "../taskFsm";
import { FakeClock } from "../testSupport/fakeClock";
import { fakeGameClients, type FakeClients } from "../testSupport/fakeGameClients";
import { startStub, type Stub } from "../testSupport/stubServers";

let market: Stub | null = null;
let navigation: Stub | null = null;
afterEach(async () => {
  await market?.close();
  await navigation?.close();
  market = navigation = null;
});

const clientsFor = async (status: number, body: unknown, until?: Promise<void>) => {
  market = await startStub(() => ({ status, body, until }));
  navigation = await startStub(() => ({ status: 500, body: {} }));
  return createGameClients({
    navigationServiceUrl: navigation.url,
    marketServiceUrl: market.url,
    agentServiceUrl: "http://127.0.0.1:1",
    fleetServiceUrl: "http://127.0.0.1:1",
    authTokenSource: { getToken: () => Promise.resolve("token-1") },
  });
};

const asked = () => market?.calls.map((c) => `${c.method} ${c.url} ${c.headers.authorization ?? "-"}`);
const kindOf = async (call: Promise<unknown>) => {
  const err: unknown = await call.then(
    () => null,
    (e: unknown) => e
  );
  expect(err).toBeInstanceOf(UpstreamCallError);
  return (err as UpstreamCallError).kind;
};

describe("the market reads go to market-service", () => {
  it("reads a stored market and a system's stored markets without Authorization", async () => {
    const clients = await clientsFor(200, { systemSymbol: "X1-AB", markets: [{ symbol: "X1-AB-C" }] });

    await expect(clients.getStoredMarkets("X1-AB")).resolves.toEqual([{ symbol: "X1-AB-C" }]);
    await clients.getStoredMarket("X1-AB-C");

    expect(asked()).toEqual(["GET /systems/X1-AB/markets -", "GET /waypoints/X1-AB-C/market -"]);
    expect(navigation?.calls).toEqual([]);
  });

  it("forces a read signed in", async () => {
    const clients = await clientsFor(200, { symbol: "X1-AB-C" });

    await clients.getFreshMarket("X1-AB-C");

    expect(asked()).toEqual(["GET /waypoints/X1-AB-C/market?forceRefresh=true Bearer token-1"]);
    expect(navigation?.calls).toEqual([]);
  });

  it("answers no markets for a system with nothing stored", async () => {
    const clients = await clientsFor(200, { systemSymbol: "X1-AB", markets: [] });
    await expect(clients.getStoredMarkets("X1-AB")).resolves.toEqual([]);
  });

  // A public read: anything but the list is a failure, never "nothing stored".
  it.each([
    ["401", 401, {}],
    ["404", 404, {}],
    ["503", 503, {}],
    ["no list", 200, {}],
    ["not JSON", 200, "nonsense"],
  ])("fails a system read answered %s", async (_name, status, body) => {
    const clients = await clientsFor(status, body);
    await expect(kindOf(clients.getStoredMarkets("X1-AB"))).resolves.toBe("unavailable");
  });

  it("gives up on a slow system read", async () => {
    let release = (): void => undefined;
    const clients = await clientsFor(200, { markets: [] }, new Promise<void>((r) => (release = r)));
    await expect(kindOf(clients.getStoredMarkets("X1-AB"))).resolves.toBe("unavailable");
    release();
  }, 10_000);
});

describe("MARKET_SERVICE_URL", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env = {
      ...saved,
      DATABASE_URL: "postgres://x",
      NAVIGATION_SERVICE_URL: "http://nav",
      AGENT_SERVICE_URL: "http://agent",
      FLEET_SERVICE_URL: "http://fleet",
      AUTH_INTROSPECTION_URL: "http://localhost:3005/auth/v1/introspect",
      AUTH_INTROSPECTION_SECRET: "introspection-secret",
      AUTH_M2M_TOKEN_URL: "http://localhost:3005/auth/v1/m2m-token",
      AUTH_M2M_CALLER_SECRET: "s3cr3t-caller-value",
    };
    delete process.env.MARKET_SERVICE_URL;
  });
  afterAll(() => {
    process.env = saved;
  });

  // Production's `docker run` sets no such variable: the container's name and port on stnet (infrastructure market-service).
  it("defaults to the market-service container", () => {
    expect(configFromEnv().marketServiceUrl).toBe("http://market-service:3006/api/market/v1");
  });

  it("takes the variable when set", () => {
    process.env.MARKET_SERVICE_URL = "http://localhost:3006/api/market/v1";
    expect(configFromEnv().marketServiceUrl).toBe("http://localhost:3006/api/market/v1");
  });
});

const waypoint = (symbol: string, marketplace = true) => ({ symbol, type: "PLANET", x: 0, y: 0, traits: marketplace ? [{ symbol: "MARKETPLACE" }] : [] });
const fuel = (symbol: string): MarketData => ({ symbol, exchange: [{ symbol: "FUEL" }] });

describe("a system's refuel points", () => {
  const waypoints = [waypoint("X1-A-1"), waypoint("X1-A-2"), waypoint("X1-A-3", false)];

  it("come from one system read", async () => {
    const getStoredMarkets = jest.fn().mockResolvedValue([fuel("X1-A-1"), fuel("X1-A-3")]);
    const onUnread = jest.fn();

    const read = await storedRefuelPoints(fakeGameClients({ getStoredMarkets }), "X1-A", waypoints, onUnread);

    expect(getStoredMarkets.mock.calls).toEqual([["X1-A"]]);
    expect([...read.refuelPoints]).toEqual(["X1-A-1"]);
    expect([...read.unread]).toEqual(["X1-A-2"]);
    expect([...read.rows.keys()]).toEqual(["X1-A-1"]);
    expect(onUnread).not.toHaveBeenCalled();
  });

  it("are all unread when the read fails, which the caller hears once", async () => {
    const failure = new UpstreamCallError("down", "unavailable");
    const onUnread = jest.fn();

    const read = await storedRefuelPoints(fakeGameClients({ getStoredMarkets: () => Promise.reject(failure) }), "X1-A", waypoints, onUnread);

    expect([...read.unread]).toEqual(["X1-A-1", "X1-A-2"]);
    expect(read.refuelPoints.size).toBe(0);
    expect(onUnread.mock.calls).toEqual([[failure]]);
  });

  it("cost no read in a system without marketplaces", async () => {
    const read = await storedRefuelPoints(fakeGameClients({}), "X1-A", [waypoint("X1-A-3", false)]);
    expect(read.rows.size).toBe(0);
  });
});

describe("a docked ship's market read", () => {
  const clock = new FakeClock(new Date("2026-01-01T12:00:00Z"));
  const priced = (age: number | null): MarketData => ({
    symbol: "X1-A-1",
    tradeGoods: [{ symbol: "IRON_ORE", sellPrice: 3, purchasePrice: 5 }],
    ...(age === null ? {} : { readAt: new Date(clock.now().getTime() - age).toISOString() }),
  });
  const read = async (getStoredMarket: FakeClients["getStoredMarket"]) => {
    const getFreshMarket = jest.fn().mockResolvedValue(priced(0));
    const ctx = {
      ship: { nav: { waypointSymbol: "X1-A-1" } } as ShipSnapshot,
      clients: fakeGameClients({ getStoredMarket, getFreshMarket }),
      clock,
    } as unknown as TaskContext;
    const answer = await readMarketHere(ctx, "X1-A-1");
    return { answer, live: getFreshMarket.mock.calls.length };
  };

  it("takes stored prices less than 60 s old", async () => {
    await expect(read(() => Promise.resolve(priced(59_000)))).resolves.toEqual({ answer: priced(59_000), live: 0 });
  });

  it.each([
    ["60 s old", priced(60_000)],
    ["of no known time", priced(null)],
    ["from the future", priced(-61_000)],
    ["without prices, just read", { symbol: "X1-A-1", tradeGoods: [], readAt: "2026-01-01T12:00:00Z" }],
    ["not there", null],
  ])("forces one read where the stored market is %s", async (_name, row) => {
    await expect(read(() => Promise.resolve(row))).resolves.toEqual({ answer: priced(0), live: 1 });
  });

  it("forces one read where the stored market cannot be read", async () => {
    await expect(read(() => Promise.reject(new UpstreamCallError("down", "unavailable")))).resolves.toEqual({ answer: priced(0), live: 1 });
  });
});
