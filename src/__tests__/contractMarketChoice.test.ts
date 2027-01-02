/**
 * @file Which market a contract is judged and bought at (meta#462), and what a discovery pass does with a ship that the
 * live markets show cannot get away (meta#500): on the scheduler against a stub game, and on discovery alone.
 */

import type { Express } from "express";
import type { Pool } from "pg";
import request from "supertest";
import { discoverAndEvaluateContracts } from "../contractDiscovery";
import { ContractRepo } from "../contractRepo";
import { createPool, migrate } from "../db";
import { EventLog } from "../eventLog";
import type { MarketData, ShipSnapshot, WaypointSummary } from "../gameClients";
import { UpstreamCallError } from "../gameClients";
import { KnobRepo } from "../knobs";
import { MarketIntelRepo } from "../marketIntelRepo";
import { ObservationRepo } from "../observations";
import { Planner } from "../planner";
import { ShipTaskRepo } from "../shipTaskRepo";
import { forceFleetTick, stopBackgroundSchedulers } from "../testSupport/appHooks";
import { bearer } from "../testSupport/authTokens";
import { createTestApp } from "../testSupport/createTestApp";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { fakeGameClients } from "../testSupport/fakeGameClients";
import { fuelAtFive, resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Recorded, type Stub } from "../testSupport/stubServers";
import { DEST, MARKET, T0, World, type Answer } from "../testSupport/world";

const OFFER = "cmcontract0000000000000002";
const NEAR = "X1-TEST-NEAR";
const CHEAP = "X1-TEST-CHEAP";

interface Site {
  x: number;
  fuel?: boolean;
  /** What IRON_ORE costs here; absent: not sold. */
  price?: number;
}

/**
 * The waypoint and market answers of the sites; everything else is the `World`'s. A `missing` row is not stored (the 401
 * of a tokenless read), a `failing` one cannot be read.
 */
class Game {
  sites: Record<string, Site> = {
    [MARKET]: { x: 0, fuel: true },
    [NEAR]: { x: 20, price: 20 },
    [CHEAP]: { x: 200, price: 10 },
    [DEST]: { x: 50, fuel: true },
  };
  readonly missing = new Set<string>();
  readonly failing = new Set<string>();
  constructor(readonly world: World) {
    world.contract.fulfilled = true;
    world.addOffer(OFFER);
  }

  answer = (req: Recorded): Answer => {
    const url = req.url.split("?")[0];
    if (url === "/systems/X1-TEST/waypoints") {
      const data = Object.entries(this.sites).map(([symbol, { x }]) => ({ symbol, type: "PLANET", x, y: 0, traits: [{ symbol: "MARKETPLACE" }] }));
      return { status: 200, body: { data } };
    }
    if (url === "/systems/X1-TEST/markets") {
      const rows = Object.keys(this.sites).map((s) => this.answer({ ...req, url: `/waypoints/${s}/market` }) as { status: number; body: unknown });
      const failed = rows.find((r) => r.status === 500);
      return failed ?? { status: 200, body: { markets: rows.filter((r) => r.status === 200).map((r) => r.body) } };
    }
    const symbol = /^\/waypoints\/([^/]+)\/market$/.exec(url)?.[1];
    if (symbol === undefined) return this.world.answer(req);
    if (req.headers.authorization === undefined) {
      if (this.failing.has(symbol)) return { status: 500, body: { error: "down" } };
      if (this.missing.has(symbol)) return { status: 401, body: { error: "not stored" } };
    }
    const { fuel, price } = this.sites[symbol];
    const body: MarketData = {
      symbol,
      exchange: fuel === true ? [{ symbol: "FUEL" }] : [],
      tradeGoods: price === undefined ? [] : [{ symbol: "IRON_ORE", sellPrice: 1, purchasePrice: price }],
    };
    return { status: 200, body };
  };
}

describe("contract discovery and the markets (meta#462, meta#500)", () => {
  let pool: Pool;
  let clock: FakeClock;
  let world: World;
  let game: Game;
  let stub: Stub;
  let app: Express;

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDatabase(pool);
    await fuelAtFive(pool);
    clock = new FakeClock(T0);
    world = new World(clock);
    game = new Game(world);
    stub = await startStub((req) => game.answer(req));
    app = createTestApp(pool, clock, {
      agentServiceUrl: stub.url,
      fleetServiceUrl: stub.url,
      navigationServiceUrl: stub.url,
      marketServiceUrl: stub.url,
      schedulerIntervalMs: 100_000,
      replanIntervalMs: 100_000_000,
    });
  });
  afterEach(async () => {
    await arm("abort");
    await stopBackgroundSchedulers(app);
    await stub.close();
  });

  const arm = (path: "arm" | "abort") =>
    request(app).post(`/api/automation/v1/autopilot/${path}`).set("Authorization", bearer()).send({ mode: "live" });
  const offer = () => new ContractRepo(pool, clock).get(OFFER);
  const run = async (count: number) => {
    for (let i = 0; i < count; i++) {
      clock.advance(2_000);
      await forceFleetTick(app);
    }
  };
  const liveReads = () =>
    stub.calls.filter((c) => c.url.startsWith("/waypoints/") && c.headers.authorization !== undefined).map((c) => c.url.split("/")[2]);
  const sent = (action: string) => stub.calls.filter((c) => c.method === "POST" && c.url.endsWith(`/${action}`));

  it("takes the dearer reachable market when the cheapest is unreachable, and buys there", async () => {
    await arm("arm");
    let boughtAt: string | undefined;
    for (let i = 0; i < 20 && boughtAt === undefined; i++) {
      await run(1);
      if (sent("purchase").length > 0) boughtAt = world.ship.nav.waypointSymbol;
    }

    expect(await offer()).toMatchObject({ status: "assigned", procurementMarket: NEAR });
    expect(boughtAt).toBe(NEAR);
  });

  it("declines as unreachable only when no market that sells the good is reachable", async () => {
    game.sites[NEAR] = { x: 150, price: 20 };
    await arm("arm");
    await run(1);

    expect(await offer()).toMatchObject({ status: "declined", procurementMarket: null });
    expect(sent("accept")).toEqual([]);
  });

  it("holds the profit threshold for the market chosen, not for the unreachable cheapest one", async () => {
    // 100 units: 91000 pays for them at 10, not at 1000.
    game.sites[NEAR] = { x: 20, price: 1000 };
    await arm("arm");
    await run(1);

    expect(await offer()).toMatchObject({ status: "declined" });
    expect(sent("accept")).toEqual([]);
  });

  it("holds the reserve floor for the market chosen", async () => {
    // At 10 the floor would hold (1001000 - 1000 - travel); at 900 it does not.
    await new KnobRepo(pool).set("credit.reserveFloor", 950_000);
    game.sites[NEAR] = { x: 20, price: 900 };
    await arm("arm");
    await run(1);

    expect(await offer()).toMatchObject({ status: "declined" });
    expect(sent("accept")).toEqual([]);
  });

  it.each([
    [NEAR, 11],
    [CHEAP, 1000],
  ])("takes %s by expected profit when both are reachable", async (chosen, nearPrice) => {
    game.sites[NEAR] = { x: 20, price: nearPrice };
    game.sites[CHEAP] = { x: 90, price: 10 };
    // A unit of distance costs more than the 100 credits NEAR's price of 11 adds.
    await arm("arm");
    await run(1);

    expect(await offer()).toMatchObject({ procurementMarket: chosen });
  });

  /** A ship with 10 fuel where it cannot refuel; the live read shows NEAR sells none, but its row is not stored. */
  const stuckOnLive = () => {
    world.ship.fuel.current = 10;
    game.sites = { [MARKET]: { x: 0, price: 10 }, [NEAR]: { x: 5 }, [DEST]: { x: 50, fuel: true } };
    game.missing.add(NEAR);
  };

  it("accepts nothing through a ship the live markets show cannot get away, and reads them once (meta#500)", async () => {
    stuckOnLive();
    await arm("arm");

    await run(20);

    expect(sent("accept")).toEqual([]);
    expect(await offer()).toBeNull();
    expect(liveReads()).toEqual([NEAR]);
  });

  it("asks a stuck ship again after an hour, or once it has moved", async () => {
    stuckOnLive();
    await arm("arm");
    await run(2);

    clock.advance(3_600_000);
    await run(2);
    expect(liveReads()).toHaveLength(2);

    world.ship.fuel.current = 9;
    await run(2);
    expect(liveReads()).toHaveLength(3);
  });

  it("asks a stuck ship switched to DRIFT on the next pass (meta#500)", async () => {
    stuckOnLive();
    await arm("arm");
    await run(2);
    expect(sent("accept")).toEqual([]);

    world.ship.nav.flightMode = "DRIFT";
    await run(1);

    expect(sent("accept")).toHaveLength(1);
  });

  it("decides nothing while the system's stored markets cannot be read, with no live read (meta#480)", async () => {
    stuckOnLive();
    game.failing.add(NEAR); // one failure fails the whole read: there are no rows to judge the ship by
    await arm("arm");

    await run(20);

    expect((await pool.query("SELECT 1 FROM event_log WHERE type IN ('planner_assignment', 'contract_evaluated')")).rowCount).toBe(0);
    expect(sent("accept")).toEqual([]);
    expect(await offer()).toBeNull();
    expect(liveReads()).toEqual([]);
  });

  const HOME: WaypointSummary = { symbol: "X1-HOME", type: "PLANET", x: 0, y: 0, traits: [{ symbol: "MARKETPLACE" }] };
  const OTHER: WaypointSummary = { ...HOME, symbol: "X1-OTHER", x: 5 };
  const shipIn = (systemSymbol: string): ShipSnapshot => ({
    symbol: "S-1",
    nav: { systemSymbol, waypointSymbol: "X1-HOME", status: "DOCKED", route: { arrival: T0.toISOString() } },
    cooldown: { expiration: null },
    fuel: { current: 100, capacity: 100 },
    cargo: { units: 0, capacity: 10, inventory: [] },
  });
  const plannerOver = (clients: ReturnType<typeof fakeGameClients>) =>
    new Planner(clients, new KnobRepo(pool), new ObservationRepo(pool, clock), new ContractRepo(pool, clock), new MarketIntelRepo(pool, clock), new ShipTaskRepo(pool, clock));

  it("has the stored rows read again although a live market read failed (meta#500)", async () => {
    const clients = fakeGameClients({
      getContracts: () => Promise.resolve([{ ...world.offers[0] }]),
      getSystemWaypoints: () => Promise.resolve([HOME, OTHER]),
      getAgent: () => Promise.resolve({ credits: 1_000_000 }),
      getShips: () => Promise.resolve([shipIn("X1")]),
      getStoredMarket: () => Promise.resolve(null),
      getFreshMarket: (symbol: string) =>
        symbol === OTHER.symbol ? Promise.reject(new UpstreamCallError("down", "unavailable")) : Promise.resolve({ symbol }),
    });
    let marketsRead = 0;

    await expect(
      discoverAndEvaluateContracts({
        pool,
        clock: new FakeClock(T0),
        contracts: new ContractRepo(pool, clock),
        events: new EventLog(pool, clock),
        clients,
        planner: plannerOver(clients),
        ship: shipIn("X1"),
        now: T0,
        isArmedLive: () => true,
        onMarketsRead: () => {
          marketsRead += 1;
        },
      })
    ).rejects.toThrow("down");

    expect(marketsRead).toBe(1);
  });

  it("takes a malformed waypoint answer as a failed read, for that ship only (meta#500)", async () => {
    const clients = fakeGameClients({
      // No traits: not the shape a waypoint has.
      getSystemWaypoints: (system: string) =>
        Promise.resolve(system === "X1-BAD" ? [{ symbol: "X1-HOME" } as WaypointSummary] : [HOME]),
      getStoredMarket: () => Promise.resolve({ symbol: "X1-HOME", exchange: [{ symbol: "FUEL" }] }),
    });
    const planner = plannerOver(clients);
    const systems: Parameters<Planner["canGetAway"]>[1] = new Map();

    await expect(planner.canGetAway(shipIn("X1-BAD"), systems, T0)).resolves.toBe(false);
    await expect(planner.canGetAway(shipIn("X1"), systems, T0)).resolves.toBe(true);
  });
});
