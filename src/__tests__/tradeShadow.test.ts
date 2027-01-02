/** meta#483: Shadow logs the trade the planner would make of market-service's opportunities. Nothing starts one. */

import type { Express } from "express";
import type { Pool } from "pg";
import request from "supertest";
import { createPool, migrate } from "../db";
import { autopilotRestored } from "../server";
import { ShipTaskRepo } from "../shipTaskRepo";
import { startTradeTask } from "../tradeTask";
import { forceFleetTick, stopBackgroundSchedulers } from "../testSupport/appHooks";
import { bearer } from "../testSupport/authTokens";
import { createTestApp } from "../testSupport/createTestApp";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { fuelAtFive, resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Recorded, type Stub } from "../testSupport/stubServers";
import { MARKET, SHIP, T0, World } from "../testSupport/world";

const BASE = "/api/automation/v1/autopilot";
const SELL = "X1-TEST-SELL";
const OPPORTUNITIES = "/systems/X1-TEST/opportunities";

describe("the trade Shadow would make (meta#483)", () => {
  jest.setTimeout(120_000);
  let pool: Pool;
  let clock: FakeClock;
  let world: World;
  let stub: Stub;
  let app: Express | null = null;
  /** What market-service answers for the opportunities. */
  let reply: () => { status: number; body: unknown; until?: Promise<void> };

  const opportunity = (fields: Record<string, unknown> = {}) => ({
    good: "IRON_ORE",
    buyWaypointSymbol: MARKET,
    sellWaypointSymbol: SELL,
    purchasePrice: 100,
    sellPrice: 150,
    buyTradeVolume: 60,
    sellTradeVolume: 60,
    buyReadAt: clock.now().toISOString(),
    sellReadAt: clock.now().toISOString(),
    ...fields,
  });
  const offering = (...entries: Record<string, unknown>[]) => {
    reply = () => ({ status: 200, body: { systemSymbol: "X1-TEST", truncated: false, opportunities: entries.map(opportunity) } });
  };

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  const freshWorld = async () => {
    await resetDatabase(pool);
    await fuelAtFive(pool);
    clock = new FakeClock(T0);
    world = new World(clock);
    world.contract.fulfilled = true;
    world.credits = 100_000;
    world.markets.push({ symbol: SELL, x: 20, price: 100, rise: 0, stored: 100, readAt: T0.toISOString() });
    offering({});
  };
  beforeEach(async () => {
    await freshWorld();
    stub = await startStub((req: Recorded) => (req.url.startsWith(OPPORTUNITIES) ? reply() : world.answer(req)));
  });
  const stop = async () => {
    if (app === null) return;
    await request(app).post(`${BASE}/abort`).set("Authorization", bearer());
    await stopBackgroundSchedulers(app);
    app = null;
  };
  afterEach(async () => {
    world.releaseAll();
    await stop();
    await stub.close();
  });

  const start = async (mode: "live" | "shadow" = "shadow") => {
    app = createTestApp(
      pool,
      clock,
      {
        agentServiceUrl: stub.url,
        fleetServiceUrl: stub.url,
        navigationServiceUrl: stub.url,
        marketServiceUrl: stub.url,
        schedulerIntervalMs: 100_000_000,
        replanIntervalMs: 100_000_000_000,
      },
      { intervalMs: 100_000_000 }
    );
    await autopilotRestored(app);
    await request(app).post(`${BASE}/arm`).set("Authorization", bearer()).send({ mode });
    return app;
  };
  const tick = async (times = 1, seconds = 40) => {
    for (let i = 0; i < times; i++) {
      if (app === null) throw new Error("not started");
      await forceFleetTick(app);
      clock.advance(seconds * 1000);
    }
  };
  const trades = async () =>
    (await pool.query<{ detail: Record<string, unknown> }>("SELECT detail FROM event_log WHERE type = 'planner_shadow_trade' ORDER BY id")).rows.map((r) => r.detail);
  const reads = () => stub.calls.filter((c) => c.url.startsWith(OPPORTUNITIES));

  it("logs the best trade with its numbers, once, and again when it changes", async () => {
    offering({ good: "COPPER", sellPrice: 130 }, {});
    await start();
    await tick(3);

    expect(await trades()).toEqual([
      expect.objectContaining({
        shipSymbol: SHIP,
        systemSymbol: "X1-TEST",
        good: "IRON_ORE",
        buyWaypoint: MARKET,
        sellWaypoint: SELL,
        units: 40,
        buyPrice: 100,
        sellPrice: 150,
        expectedProfit: 1900,
      }),
    ]);
    const [first] = await trades();
    expect(Object.keys(first)).toEqual(expect.arrayContaining(["buyReadAt", "sellReadAt", "hours", "creditsPerHour"]));

    offering({ good: "COPPER", sellPrice: 200 }, {});
    await tick(2);
    expect((await trades()).map((d) => d.good)).toEqual(["IRON_ORE", "COPPER"]);
  });

  it("starts nothing and spends no game request", async () => {
    await start();
    await tick(3);

    expect(await trades()).toHaveLength(1);
    expect(stub.calls.filter((c) => c.method !== "GET" && c.url !== "/copy/reconcile")).toEqual([]);
    expect(world.freshReads).toEqual([]);
    expect((await new ShipTaskRepo(pool, clock).get(SHIP))?.taskKind ?? "mining").not.toBe("trade");
    expect(reads()[0].url).toBe(`${OPPORTUNITIES}?limit=1000`);
    expect(reads()[0].headers.authorization).toBeUndefined();
  });

  it("does not read the opportunities in Live", async () => {
    await start("live");
    await tick(3);

    expect(reads()).toEqual([]);
    expect(await trades()).toEqual([]);
  });

  it("logs no trade of a pair another ship holds", async () => {
    const tasks = new ShipTaskRepo(pool, clock);
    const other = await tasks.getOrCreate("TRADER-2");
    await tasks.save(startTradeTask(other, { good: "IRON_ORE", buyWaypoint: MARKET, sellWaypoint: SELL, budget: 1, share: 1, minMarginPercent: 0, maxPriceAgeMs: 1 }));
    await start();
    await tick(2);

    expect(reads().length).toBeGreaterThan(0);
    expect(await trades()).toEqual([]);
  });

  it.each([
    ["answers", () => { offering({}); }],
    ["fails", () => (reply = () => ({ status: 503, body: {} }))],
  ])("keeps the read for 30 seconds where it %s", async (_name, set) => {
    set();
    await start();
    await tick(6, 5);
    expect(reads()).toHaveLength(1);
    await tick(1, 5);
    expect(reads()).toHaveLength(2);
  });

  /** Everything the run did besides the trade read and its log. */
  const run = async () => {
    stub.calls.length = 0;
    await start();
    await tick(3);
    const events = (await pool.query<{ type: string; detail: unknown }>("SELECT type, detail FROM event_log WHERE type <> 'planner_shadow_trade' ORDER BY id")).rows;
    const calls = stub.calls.filter((c) => !c.url.startsWith(OPPORTUNITIES)).map((c) => `${c.method} ${c.url}`).sort();
    return { events, calls, trades: (await trades()).length };
  };

  it.each([
    ["is down", () => (reply = () => ({ status: 503, body: {} }))],
    ["is slow", () => (reply = () => ({ status: 200, body: {}, until: new Promise<void>((done) => {
      setTimeout(done, 3000);
    }) }))],
    ["answers nonsense", () => (reply = () => ({ status: 200, body: { opportunities: "none" } }))],
    ["answers entries that are no opportunities", () => (reply = () => ({ status: 200, body: { opportunities: [null, 7, { good: "IRON_ORE" }] } }))],
  ])("decides the other kinds the same where market-service %s", async (_name, set) => {
    const { trades: offered, ...withTrade } = await run();
    await stop();
    await freshWorld();
    set();
    const { trades: none, ...without } = await run();

    expect([offered, none]).toEqual([1, 0]);
    expect(withTrade.events.some((e) => e.type === "planner_shadow_assignment")).toBe(true);
    expect(without).toEqual(withTrade);
  });
});
