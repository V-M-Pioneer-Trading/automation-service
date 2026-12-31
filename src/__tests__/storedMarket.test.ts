import { createServer } from "http";
import type { AddressInfo } from "net";
import { createGameClients, UpstreamCallError } from "../gameClients";
import { startStub, type Stub } from "../testSupport/stubServers";

// meta#394: the refuel-point read is navigation-service's stored row. A token would make it call the game.
describe("getStoredMarket", () => {
  let upstream: Stub | null = null;
  afterEach(async () => {
    await upstream?.close();
    upstream = null;
  });

  let tokensAsked = 0;
  const clientsFor = (url: string) =>
    createGameClients({
      navigationServiceUrl: url,
      marketServiceUrl: url,
      agentServiceUrl: url,
      fleetServiceUrl: url,
      authTokenSource: { getToken: () => Promise.resolve(`token-${String(++tokensAsked)}`) },
    });
  const answering = async (status: number, body: unknown) => {
    upstream = await startStub(() => ({ status, body }));
    return clientsFor(upstream.url);
  };
  const unavailable = async (call: Promise<unknown>) => {
    const err: unknown = await call.then(
      () => null,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(UpstreamCallError);
    expect((err as UpstreamCallError).kind).toBe("unavailable");
  };

  it("reads the stored row without Authorization and without forceRefresh, never asking the token source", async () => {
    tokensAsked = 0;
    const clients = await answering(200, { symbol: "X1-M", exchange: [{ symbol: "FUEL" }] });

    await expect(clients.getStoredMarket("X1-M")).resolves.toEqual({ symbol: "X1-M", exchange: [{ symbol: "FUEL" }] });

    expect(upstream?.calls.map((c) => `${c.method} ${c.url}`)).toEqual(["GET /waypoints/X1-M/market"]);
    expect(upstream?.calls[0].headers.authorization).toBeUndefined();
    expect(tokensAsked).toBe(0);
  });

  // meta#460: the other side of the pair. Signed in and past the cache, so it is a method of its own.
  it("getFreshMarket reads signed in with forceRefresh", async () => {
    const clients = await answering(200, { symbol: "X1-M" });

    await expect(clients.getFreshMarket("X1-M")).resolves.toEqual({ symbol: "X1-M" });

    expect(upstream?.calls.map((c) => `${c.method} ${c.url}`)).toEqual(["GET /waypoints/X1-M/market?forceRefresh=true"]);
    expect(upstream?.calls[0].headers.authorization).toMatch(/^Bearer token-/);
  });

  it("answers null for 401, no stored row", async () => {
    const clients = await answering(401, { error: { message: "a bearer token is required" } });
    await expect(clients.getStoredMarket("X1-M")).resolves.toBeNull();
  });

  it.each([403, 404, 500])("is unavailable on %i", async (status) => {
    await unavailable((await answering(status, {})).getStoredMarket("X1-M"));
  });

  it("is unavailable on a body that does not parse", async () => {
    await unavailable((await answering(200, "{ broken")).getStoredMarket("X1-M"));
  });

  it.each(["headers", "body"])("is unavailable when the %s hang, within the fixed 2 s", async (part) => {
    const server = createServer((_req, res) => {
      if (part === "body") res.writeHead(200).write("{");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const started = Date.now();
      await unavailable(clientsFor(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`).getStoredMarket("X1-M"));
      expect(Date.now() - started).toBeLessThan(4000);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
