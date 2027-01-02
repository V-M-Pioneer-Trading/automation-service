/**
 * @file meta#483: a trading trip buys one good at one market and sells it at another. Nothing starts one yet, so the
 * tests write its row. Real scheduler ticks, routes and Postgres against the stub game.
 */

import type { Express } from "express";
import type { Pool, PoolClient } from "pg";
import request from "supertest";
import { ConfirmedCycles } from "../confirmedCycles";
import { ContractRepo } from "../contractRepo";
import { createPool, migrate } from "../db";
import { autopilotRestored, stopSchedulers } from "../server";
import { ShipTaskRepo, type ShipTask } from "../shipTaskRepo";
import { startTradeTask, type TradeOrder } from "../tradeTask";
import { openBuySpend } from "../tradeNote";
import { forceAnomalyTick, forceFleetTick, stopBackgroundSchedulers } from "../testSupport/appHooks";
import { bearer } from "../testSupport/authTokens";
import { createTestApp } from "../testSupport/createTestApp";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { fuelAtFive, resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Recorded, type Stub } from "../testSupport/stubServers";
import { unclearShipOrder } from "../testSupport/unclearShipOrder";
import { MARKET, SHIP, T0, World, type WorldMarket } from "../testSupport/world";

const BASE = "/api/automation/v1/autopilot";
const SELL = "X1-TEST-SELL";
const THIRD = "X1-TEST-THIRD";
const SECOND = "TRADER-2";
const FLOOR = 5000;

const market = (symbol: string, x: number, fields: Partial<WorldMarket>): WorldMarket => ({
  symbol,
  x,
  price: 100,
  rise: 0,
  stored: 100,
  readAt: T0.toISOString(),
  ...fields,
});

describe("trading (meta#483)", () => {
  jest.setTimeout(120_000);
  let pool: Pool;
  let clock: FakeClock;
  let world: World;
  let stub: Stub;
  let apps: Express[];
  /** What each purchase was judged on and cost, as the game saw it. */
  let purchases: { ship: string; units: number; price: number; selling: number; creditsAfter: number }[];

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
    world.contract.fulfilled = true;
    world.chargesPurchases = true;
    world.volume = 10;
    world.credits = 100_000;
    Object.assign(world.markets[0], { price: 100, stored: 100, sell: 40, sellStored: 40 });
    world.markets.push(market(SELL, 20, { sell: 150, sellStored: 150 }));
    purchases = [];
    books = new Map();
    stub = await startStub((req) => answer(req));
    apps = [];
  });
  afterEach(async () => {
    world.releaseAll();
    for (const a of apps) {
      await request(a).post(`${BASE}/abort`).set("Authorization", bearer());
      await stopBackgroundSchedulers(a);
    }
    await stub.close();
  });

  /** What each ship paid, received and holds of it, by the game's own books. */
  let books: Map<string, { bought: number; paid: number; sold: number; received: number }>;

  const answer = (req: Recorded) => {
    const trading = /^\/ships\/([^/]+)\/(purchase|sell)$/.exec(req.url.split("?")[0]);
    const credits = world.credits;
    const [unitsIn, unitsOut] = [world.unitsBought, world.unitsSold];
    const at = trading === null ? undefined : world.markets.find((m) => m.symbol === world.ships.get(trading[1])?.nav.waypointSymbol);
    const askedAt = at?.price ?? 0;
    const result = world.answer(req);
    if (req.method === "POST" && trading !== null) {
      const [, ship] = trading;
      const book = books.get(ship) ?? { bought: 0, paid: 0, sold: 0, received: 0 };
      books.set(ship, book);
      const units = world.unitsBought - unitsIn;
      if (units > 0) {
        book.bought += units;
        book.paid += credits - world.credits;
        purchases.push({ ship, units, price: askedAt, selling: world.markets[1].sellStored ?? 0, creditsAfter: world.credits });
      }
      if (world.unitsSold > unitsOut) {
        book.sold += world.unitsSold - unitsOut;
        book.received += world.credits - credits;
      }
    }
    return result;
  };

  const newApp = async (mode: "live" | "shadow" = "live"): Promise<Express> => {
    const app = createTestApp(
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
    apps.push(app);
    await autopilotRestored(app);
    await request(app).post(`${BASE}/arm`).set("Authorization", bearer()).send({ mode });
    return app;
  };
  const restart = async (app: Express): Promise<Express> => {
    await stopSchedulers(app);
    return newApp();
  };
  const tasks = () => new ShipTaskRepo(pool, clock);
  const row = async (ship = SHIP): Promise<ShipTask> => {
    const task = await tasks().get(ship);
    if (task === null) throw new Error("no row");
    return task;
  };
  const events = async (type: string) =>
    (await pool.query<{ detail: Record<string, unknown> }>("SELECT detail FROM event_log WHERE type = $1 ORDER BY id", [type])).rows.map((r) => r.detail);
  const reasons = async () => (await events("trade_buy_stopped")).map((d) => d.reason);
  const posts = (action: string) => stub.calls.filter((c) => c.method === "POST" && c.url.endsWith(`/${action}`));
  const order = (fields: Partial<TradeOrder> = {}): TradeOrder => ({
    good: "IRON_ORE",
    buyWaypoint: MARKET,
    sellWaypoint: SELL,
    budget: 50_000,
    share: 1,
    minMarginPercent: 0,
    maxPriceAgeMs: 30 * 60_000,
    ...fields,
  });
  const seed = async (fields: Partial<TradeOrder> = {}, ship = SHIP) => {
    await tasks().save(startTradeTask(await tasks().getOrCreate(ship), order(fields)));
  };
  const reconcile = () => {
    clock.advance(200_000);
    world.reconcile();
  };
  const tick = async (app: Express) => {
    await forceFleetTick(app);
    clock.advance(5000);
  };
  /** Ticks until `done`, with a reconcile every twenty ticks. */
  const until = async (app: Express, done: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 100; i++) {
      if (await done()) return;
      await tick(app);
      if (i % 20 === 19) reconcile();
    }
    throw new Error("never done");
  };
  const over = async () => (await events("trade_finished")).length > 0 || (await row()).asteroidWaypoint === null;
  const run = async (fields: Partial<TradeOrder> = {}) => {
    const app = await newApp();
    await seed(fields);
    await until(app, over);
    return app;
  };
  const sellMarket = () => world.markets[1];
  const addThird = (fields: Partial<WorldMarket>) => world.markets.push(market(THIRD, 30, fields));

  describe("a trip", () => {
    it("buys batch by batch, flies, sells, and reports the cycle", async () => {
      await run();

      expect(posts("purchase")).toHaveLength(4);
      expect(world.unitsBought).toBe(40);
      expect(world.unitsSold).toBe(40);
      expect(world.ship.nav.waypointSymbol).toBe(SELL);
      expect(world.credits).toBe(100_000 - 4000 + 6000);
      expect(await events("trade_finished")).toEqual([
        { shipSymbol: SHIP, good: "IRON_ORE", buyWaypoint: MARKET, sellWaypoint: SELL, units: 40, spent: 4000, revenue: 6000, rerouted: false },
      ]);
      expect(await events("trade_loss")).toEqual([]);
      // What the real fall of the price is measured from later: each sale of the trip, in order, with its price.
      const sales = await events("trade_sell");
      expect(sales.map((d) => [d.unitsHeld, d.units, d.unitPrice, d.tradeVolume])).toEqual([
        [40, 10, 150, 10],
        [30, 10, 150, 10],
        [20, 10, 150, 10],
        [10, 10, 150, 10],
      ]);
      expect(new Set(sales.map((d) => d.cycle)).size).toBe(1);
      expect(sales[0].cycle).toBe(posts("sell")[0].headers["x-work-cycle"]);
      const done = await row();
      expect(done.asteroidWaypoint).toBeNull();
      expect(done.trade).toBeUndefined();

      const [bought, sold] = [posts("purchase")[0], posts("sell")[0]];
      expect(bought.headers["x-work-kind"]).toBe("trade");
      expect(bought.headers["x-work-from"]).toBe(MARKET);
      expect(bought.headers["x-work-to"]).toBe(SELL);
      expect(bought.headers["x-work-good"]).toBe("IRON_ORE");
      expect(sold.headers["x-work-cycle"]).toBe(bought.headers["x-work-cycle"]);
      expect(stub.calls.filter((c) => c.url === "/earnings/cycles")).toHaveLength(1);
      // The first batch of the stop reads the market live; the later ones judge the stored row.
      expect(world.freshReads.filter((m) => m === MARKET)).toHaveLength(1);
    });

    it("keeps the one pair of good and buying market to one ship", async () => {
      await seed();
      await expect(seed({}, SECOND)).rejects.toThrow(/ship_task_one_trade_per_market/);
    });
  });

  describe("before a purchase", () => {
    const nothingBought = async () => {
      expect(posts("purchase")).toHaveLength(0);
      expect(posts("navigate")).toHaveLength(0);
      expect((await row()).asteroidWaypoint).toBeNull();
      expect(await events("trade_finished")).toEqual([]);
      expect(stub.calls.filter((c) => c.url === "/earnings/cycles")).toHaveLength(0);
    };

    it("buys nothing where the price rose past the selling price", async () => {
      world.markets[0].price = 160;
      await run();
      await nothingBought();
      expect(await reasons()).toEqual(["the next batch does not gain enough"]);
    });

    it("buys nothing at exactly the selling price, though no minimum is asked", async () => {
      world.markets[0].price = 150;
      await run({ minMarginPercent: 0 });
      await nothingBought();
    });

    // 10 units cost 1,000 and bring 1,500, less 100 of fuel: a margin of 40 %.
    it("buys nothing below the margin", async () => {
      await run({ minMarginPercent: 41 });
      await nothingBought();
    });

    it("buys at exactly the margin", async () => {
      await run({ minMarginPercent: 40 });
      expect(world.unitsBought).toBe(40);
    });

    // A row stored before meta#483's margin: 200 gained on 1,200 is 16 %, 100 on 1,300 is under the default of 10 %.
    it.each([
      [120, 10],
      [130, 0],
    ])("takes the default margin for a row that names a minimum profit, price %i", async (price, units) => {
      world.markets[0].price = world.markets[0].stored = price;
      const app = await newApp();
      await seed();
      await pool.query(`UPDATE ship_task SET trade = (trade - 'minMarginPercent') || '{"minProfit": 1}' WHERE ship_symbol = $1`, [SHIP]);
      await until(app, over);
      expect(world.unitsBought > 0 ? 10 : 0).toBe(units);
    });

    // meta#483, an assumption: two purchases raised the price from 100 to 120, 9.5 % each, so the third sale of ten units
    // is expected at 0.905 * 0.905 of the selling price: 1,227 for 1,200. Without the fall it would gain 25 %.
    it("expects our own sales to lower the selling price by what our purchases raised the buying price", async () => {
      world.markets[0].rise = 10;
      await run({ minMarginPercent: 10 });
      expect(world.unitsBought).toBe(20);
      expect(await reasons()).toEqual(["the next batch does not gain enough"]);
    });

    it("counts the rise of one purchase once for each sale before the batch, not the whole rise", async () => {
      world.markets[0].rise = 10;
      await run({ minMarginPercent: 2 });
      expect(world.unitsBought).toBe(30);
    });

    it("counts the fuel to the selling market against the first batch", async () => {
      // A batch of one unit gains 1 and the flight of 20 costs more.
      world.markets[0].price = 149;
      world.volume = 1;
      await run({ minMarginPercent: 0 });
      await nothingBought();
    });

    it("buys nothing where the first batch only earns its fuel back", async () => {
      // 10 units gain 10 each and the flight of 20 costs 100: nothing is left, and nothing is not a gain.
      world.markets[0].price = world.markets[0].stored = 140;
      await run({ minMarginPercent: 0 });
      await nothingBought();
    });

    it("counts the fuel of the flight against the first batch only", async () => {
      const app = await newApp();
      await seed();
      await until(app, () => posts("purchase").length === 1);
      // A later batch gains 50, less than the flight costs, and the flight is paid for by then.
      Object.assign(sellMarket(), { sell: 105, sellStored: 105 });
      await until(app, over);
      expect(world.unitsBought).toBe(40);
    });

    it("ends the trip where the selling market is out of reach", async () => {
      sellMarket().x = 5000;
      await run();
      await nothingBought();
      expect(await reasons()).toEqual(["the selling market is out of reach"]);
    });

    it.each([
      ["the selling price is older than the limit", () => (sellMarket().readAt = new Date(T0.getTime() - 31 * 60_000).toISOString()), "the selling price is too old"],
      ["the selling market no longer buys the good", () => (sellMarket().goods = ["COPPER"]), "the selling market does not buy the good"],
      ["the market shows no trade volume", () => (world.volume = undefined), "the buying market shows no trade volume"],
      ["the floor leaves too little", () => (world.credits = FLOOR + 99), "not enough credits"],
    ])("buys nothing where %s", async (_name, set, reason) => {
      set();
      await run();
      await nothingBought();
      expect(await reasons()).toEqual([reason]);
    });

    it("buys nothing with the credits a ship purchase still unanswered may have taken (meta#518)", async () => {
      // The limit of a ship shown at 500 is 550: what is left above the floor buys nothing.
      world.credits = FLOOR + 600;
      await unclearShipOrder(pool, 500);
      await run();
      await nothingBought();
      expect(await reasons()).toEqual(["not enough credits"]);
    });

    it("buys nothing while the credits cannot be read", async () => {
      world.creditsUnread = true;
      const app = await newApp();
      await seed();
      for (let i = 0; i < 10; i++) await tick(app);
      expect(posts("purchase")).toHaveLength(0);
      world.creditsUnread = false;
      await until(app, over);
      expect(world.unitsBought).toBe(40);
    });

    it("leaves goods of the same good that it did not buy alone", async () => {
      world.load(world.ship, 5);
      await run();
      await nothingBought();
      expect(world.ship.cargo.units).toBe(5);
    });

    it("never takes the credits below the floor", async () => {
      world.credits = FLOOR + 1500;
      await run();
      expect(world.unitsBought).toBe(15);
      expect(purchases.at(-1)?.creditsAfter).toBe(FLOOR);
      expect(world.unitsSold).toBe(15);
    });

    it("spends at most the share of the credits above the floor over the whole trip", async () => {
      world.credits = FLOOR + 20_000;
      await run({ share: 0.1 });
      expect(world.unitsBought).toBe(20);
    });

    it("spends at most the budget", async () => {
      await run({ budget: 2500 });
      expect(world.unitsBought).toBe(25);
    });
  });

  describe("between batches", () => {
    it("stops when the next batch would not gain, with the hold part empty", async () => {
      world.markets[0].rise = 30;
      await run();
      expect(purchases.map((p) => p.price)).toEqual([100, 130]);
      expect(world.unitsSold).toBe(20);
    });

    it.each([
      ["falls", () => (sellMarket().sellStored = 100), "the next batch does not gain enough"],
      ["is gone", () => (sellMarket().goods = ["COPPER"]), "the selling market does not buy the good"],
    ])("asks the selling market again: its stored price %s", async (_name, change, reason) => {
      const app = await newApp();
      await seed();
      await until(app, () => posts("purchase").length === 1);
      change();
      await until(app, async () => (await reasons()).length > 0);
      expect(posts("purchase")).toHaveLength(1);
      expect(await reasons()).toEqual([reason]);
      expect((await row()).phase).toBe("TRADE_TRAVEL_TO_SELL");
    });

    it("asks the selling market again: its price got too old", async () => {
      const app = await newApp();
      await seed();
      await until(app, () => posts("purchase").length === 1);
      clock.advance(31 * 60_000);
      world.reconcile();
      await until(app, async () => (await reasons()).length > 0);
      expect(posts("purchase")).toHaveLength(1);
      expect(await reasons()).toEqual(["the selling price is too old"]);
    });

    it("sends the ship on to sell where buying keeps failing", async () => {
      const app = await newApp();
      await seed();
      await until(app, () => posts("purchase").length === 1);
      const answering = world.answer;
      world.answer = (req) => (req.url.includes("/systems/X1-TEST/waypoints") ? { status: 404, body: {} } : answering(req));
      for (let i = 0; i < 10 && (await row()).phase === "TRADE_BUY"; i++) await tick(app);
      world.answer = answering;
      expect(await reasons()).toEqual(["buying keeps failing"]);
      await until(app, over);
      expect(world.unitsSold).toBe(10);
    });

    it("stops at a refused purchase", async () => {
      world.refused.set("purchase", 400);
      await run();
      expect(posts("purchase")).toHaveLength(1);
      expect(await reasons()).toEqual(["purchase refused"]);
      expect((await row()).asteroidWaypoint).toBeNull();
    });
  });

  describe("at the selling market", () => {
    const loaded = async (app: Express) => until(app, async () => (await row()).phase === "TRADE_TRAVEL_TO_SELL");
    const holding = async () => {
      const app = await newApp();
      await seed();
      await loaded(app);
      return app;
    };
    const crash = () => Object.assign(sellMarket(), { sell: 60, sellStored: 60, readAt: clock.now().toISOString() });

    it("sells at the price paid, without looking elsewhere", async () => {
      addThird({ sell: 200, sellStored: 200 });
      const app = await holding();
      Object.assign(sellMarket(), { sell: 100, sellStored: 100, readAt: clock.now().toISOString() });
      await until(app, over);
      expect(await events("trade_rerouted")).toEqual([]);
      expect(await events("trade_loss")).toEqual([]);
    });

    it("below the price paid, flies once to a market that brings more", async () => {
      addThird({ sell: 140, sellStored: 140 });
      const app = await holding();
      crash();
      world.markets[2].readAt = clock.now().toISOString();
      await until(app, over);
      expect(await events("trade_rerouted")).toEqual([{ shipSymbol: SHIP, tradeSymbol: "IRON_ORE", from: SELL, to: THIRD }]);
      expect(world.ship.nav.waypointSymbol).toBe(THIRD);
      expect((await events("trade_finished"))[0]).toMatchObject({ sellWaypoint: THIRD, revenue: 5600, rerouted: true });
      expect(await events("trade_loss")).toEqual([]);
    });

    it("sells at the loss where the better price is too old, and reports it once", async () => {
      addThird({ sell: 140, sellStored: 140, readAt: new Date(T0.getTime() - 60 * 60_000).toISOString() });
      const app = await holding();
      crash();
      await until(app, over);
      expect(await events("trade_rerouted")).toEqual([]);
      expect(await events("trade_loss")).toEqual([
        { shipSymbol: SHIP, good: "IRON_ORE", buyWaypoint: MARKET, sellWaypoint: SELL, amount: 1600, units: 40, estimated: false },
      ]);
      await forceAnomalyTick(app);
      await forceAnomalyTick(app);
      const { rows } = await pool.query("SELECT detail FROM anomaly WHERE type = 'trade_loss'");
      expect(rows).toHaveLength(1);
    });

    it("reroutes at most once: a loss at the second market is taken there", async () => {
      addThird({ sell: 40, sellStored: 140 });
      world.markets.push(market("X1-TEST-FOURTH", 40, { sell: 145, sellStored: 145 }));
      const app = await holding();
      crash();
      world.markets[2].readAt = clock.now().toISOString();
      world.markets[3].readAt = new Date(T0.getTime() - 60 * 60_000).toISOString();
      await until(app, async () => (await events("trade_rerouted")).length === 1);
      world.markets[3].readAt = clock.now().toISOString();
      world.markets[3].sell = 145;
      await until(app, over);
      expect(await events("trade_rerouted")).toHaveLength(1);
      expect(world.ship.nav.waypointSymbol).toBe(THIRD);
      expect((await events("trade_loss"))[0]).toMatchObject({ sellWaypoint: THIRD, amount: 2400 });
    });

    it("takes the one look when its own sales lower the price", async () => {
      addThird({ sell: 140, sellStored: 140 });
      const app = await holding();
      Object.assign(sellMarket(), { fall: 60, readAt: new Date(0).toISOString() });
      world.markets[2].readAt = clock.now().toISOString();
      // A minute and more between ticks, so each sale reads the market live.
      for (let i = 0; i < 100 && !(await over()); i++) {
        await tick(app);
        clock.advance(70_000);
        world.reconcile();
      }
      // 150 for the first batch, then 90: below the 100 paid.
      expect((await events("trade_sell")).map((d) => d.totalPrice)).toEqual([1500, 1400, 1400, 1400]);
    });

    it("waits where the selling market shows no prices, and does not fly off", async () => {
      addThird({ sell: 140, sellStored: 140 });
      const app = await holding();
      sellMarket().unpriced = true;
      sellMarket().readAt = new Date(0).toISOString();
      for (let i = 0; i < 20; i++) await tick(app);
      expect(await events("trade_rerouted")).toEqual([]);
      expect(posts("sell")).toHaveLength(0);
      sellMarket().unpriced = false;
      await until(app, over);
      expect(world.unitsSold).toBe(40);
    });

    it("takes a market that shows a price before one that only lists the good", async () => {
      // The priced market is far and brings less than its fuel; the other is next door and shows nothing.
      addThird({ x: 21, unpriced: true });
      world.markets.push(market("X1-TEST-FOURTH", 100, { sell: 1, sellStored: 1 }));
      const app = await holding();
      world.markets[0].goods = ["COPPER"];
      sellMarket().goods = ["COPPER"];
      sellMarket().readAt = new Date(0).toISOString();
      await until(app, async () => (await events("trade_rerouted")).length > 0);
      expect((await events("trade_rerouted"))[0]).toMatchObject({ to: "X1-TEST-FOURTH" });
    });

    it("finds another buyer where the market no longer buys the good, also after the reroute", async () => {
      addThird({ sell: 140, sellStored: 140 });
      world.markets.push(market("X1-TEST-FOURTH", 40, { sell: 50, sellStored: 50 }));
      const app = await holding();
      sellMarket().goods = ["COPPER"];
      sellMarket().readAt = new Date(0).toISOString();
      await until(app, async () => (await events("trade_rerouted")).length === 1);
      world.markets[2].goods = ["COPPER"];
      world.markets[2].readAt = new Date(0).toISOString();
      await until(app, over);
      expect((await events("trade_rerouted")).map((d) => d.to)).toEqual([THIRD, "X1-TEST-FOURTH"]);
      expect(world.unitsSold).toBe(40);
      expect(await events("trade_loss")).toHaveLength(1);
    });

    it("waits with the goods where no market buys them, and sells when one does", async () => {
      const app = await holding();
      sellMarket().goods = ["COPPER"];
      world.markets[0].goods = ["COPPER"];
      sellMarket().readAt = new Date(0).toISOString();
      for (let i = 0; i < 30; i++) await tick(app);
      expect(posts("sell")).toHaveLength(0);
      expect((await row()).phase).toBe("TRADE_SELL");
      expect(await events("trade_no_market_found")).toHaveLength(1);
      sellMarket().goods = undefined;
      clock.advance(11 * 60_000);
      await until(app, over);
      expect(world.unitsSold).toBe(40);
    });
  });

  describe("a lost answer", () => {
    const spentOnce = async () => {
      const [done] = await events("trade_finished");
      expect(done).toMatchObject({ units: world.unitsBought, spent: world.unitsBought * 100, revenue: world.unitsSold * 150 });
      expect(world.unitsBought).toBe(40);
      expect(world.unitsSold).toBe(40);
    };

    it.each(
      (["purchase", "sell"] as const).flatMap((action) =>
        [1, 2, 4].flatMap((nth) =>
          [true, false].flatMap((carried) => [true, false].flatMap((late) => [true, false].map((restarted) => [action, nth, carried, late, restarted] as const)))
        )
      )
    )("%s %s, carried out %s, copy late %s, restart %s: bought once, sold once, counted once", async (action, nth, carried, late, restarted) => {
      world.faults.push({ action, nth, carried, late });
      let app = await newApp();
      await seed();
      await until(app, () => posts(action).length === nth);
      if (restarted) app = await restart(app);
      await until(app, over);
      await spentOnce();
      expect(purchases.every((p) => p.price < p.selling)).toBe(true);
    });

    it("holds the money of an open purchase once, then the rest of the budget", async () => {
      world.faults.push({ action: "purchase", nth: 2, carried: true, late: true });
      const app = await newApp();
      await seed({ budget: 4000 });
      await until(app, () => posts("purchase").length === 2);
      const contracts = new ContractRepo(pool, clock);
      // The trade still owes 3,000 of its budget; the open note is part of that.
      expect(await contracts.committedSpend([world.ship])).toBe(3000);
      // Without the ship in the fleet only the note counts.
      expect(await contracts.committedSpend([])).toBe(1000);
      expect(await openBuySpend(pool)).toBe(1000);
    });

    it("books a purchase that reached the game when the result was thrown away", async () => {
      const release = world.hold("purchase");
      const app = await newApp();
      await seed();
      await until(app, async () => (await row()).phase === "TRADE_BUY");
      const ticking = (async () => {
        for (let i = 0; i < 10 && posts("purchase").length === 0; i++) await tick(app);
      })();
      while (posts("purchase").length === 0) await new Promise((r) => setTimeout(r, 10));
      await request(app).post(`${BASE}/abort`).set("Authorization", bearer());
      release();
      await ticking;
      const next = await restart(app);
      await until(next, over);
      await spentOnce();
    });
  });

  describe("random worlds", () => {
    const random = (seed: number) => {
      let a = seed;
      return () => {
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    };

    it.each(Array.from({ length: 40 }, (_, i) => i + 1))("world %i keeps the rules through pauses, lost answers, restarts and hand takes", async (no) => {
      const next = random(no);
      const pick = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
      world.credits = FLOOR + pick(500, 20_000);
      world.volume = pick(3, 20);
      world.markets[0].rise = pick(0, 12);
      world.markets.push(market(THIRD, 30, { sell: 40, sellStored: 40, price: 90, stored: 90, rise: pick(0, 12) }));
      world.addShip(SECOND);
      for (const action of ["purchase", "sell"] as const) {
        for (let i = pick(0, 2); i > 0; i--) {
          const refused = next() < 0.2;
          world.faults.push({ action, nth: pick(1, 6), carried: !refused && next() < 0.6, late: next() < 0.5, status: refused ? 400 : 503 });
        }
      }
      const limits = new Map([
        [SHIP, { budget: pick(500, 8000), share: pick(1, 10) / 10, buy: MARKET }],
        [SECOND, { budget: pick(500, 8000), share: pick(1, 10) / 10, buy: THIRD }],
      ]);
      let app = await newApp();
      for (const [ship, l] of limits) await seed({ budget: l.budget, share: l.share, buyWaypoint: l.buy }, ship);
      const taken = new Map<string, number>();
      const crashAt = pick(3, 30);
      for (let i = 0; i < 300; i++) {
        const rows = [await row(SHIP), await row(SECOND)];
        if (rows.every((r) => r.manual || r.asteroidWaypoint === null)) break;
        const dice = next();
        if (dice < 0.03) app = await restart(app);
        else if (dice < 0.07) {
          await request(app).post(`${BASE}/pause`).set("Authorization", bearer());
          await tick(app);
          await request(app).post(`${BASE}/arm`).set("Authorization", bearer()).send({ mode: "live" });
        } else if (dice < 0.08) {
          const ship = next() < 0.5 ? SHIP : SECOND;
          await request(app).post(`${BASE}/ships/${ship}/manual`).set("Authorization", bearer()).expect(200);
          if (!taken.has(ship)) taken.set(ship, purchases.filter((p) => p.ship === ship).length);
        }
        if (i === crashAt && next() < 0.5) Object.assign(sellMarket(), { sell: 60, sellStored: 60, readAt: clock.now().toISOString() });
        await tick(app);
        if (i % 20 === 19) reconcile();
      }

      for (const p of purchases) {
        expect(p.creditsAfter).toBeGreaterThanOrEqual(FLOOR);
        expect(p.price).toBeLessThan(p.selling);
      }
      const finished = await events("trade_finished");
      // A purchase nobody answered is booked at the price it was judged on, not at the one paid (meta#606).
      const guessed = new Set((await events("trade_unclear_settled")).filter((e) => e.action === "buy" && e.happened).map((e) => e.shipSymbol));
      // The one-batch risk of a rising price, as on a contract: a batch can cost what the guess did not see.
      const slack = (ship: string) => world.markets[ship === SHIP ? 0 : 2].rise * (world.volume ?? 0);
      for (const [ship, l] of limits) {
        const book = books.get(ship) ?? { bought: 0, paid: 0, sold: 0, received: 0 };
        expect(book.paid).toBeLessThanOrEqual(l.budget + slack(ship));
        const done = finished.filter((e) => e.shipSymbol === ship);
        if (taken.has(ship)) {
          expect(purchases.filter((p) => p.ship === ship)).toHaveLength(taken.get(ship) ?? 0);
          continue;
        }
        const end = await row(ship);
        expect(end.asteroidWaypoint).toBeNull();
        expect(world.ships.get(ship)?.cargo.units).toBe(0);
        expect(book.sold).toBe(book.bought);
        if (book.bought === 0) expect(done).toEqual([]);
        else {
          expect(done).toEqual([expect.objectContaining({ units: book.bought, revenue: book.received })]);
          if (!guessed.has(ship)) expect(done[0].spent).toBe(book.paid);
          else expect(Math.abs((done[0].spent as number) - book.paid)).toBeLessThanOrEqual(3 * slack(ship));
        }
      }
    });
  });

  describe("by hand and other work", () => {
    it("drops the task and its reservation when the ship is taken, and leaves the goods aboard", async () => {
      const app = await newApp();
      await seed({ budget: 4000 });
      await until(app, () => posts("purchase").length === 2);
      await request(app).post(`${BASE}/ships/${SHIP}/manual`).set("Authorization", bearer()).expect(200);
      expect((await row()).trade).toBeUndefined();
      expect(await new ContractRepo(pool, clock).committedSpend([world.ship])).toBe(0);
      expect(world.ship.cargo.units).toBe(20);
    });

    it("cannot be pinned or pressed", async () => {
      const app = await newApp("shadow");
      await seed();
      await request(app).post(`${BASE}/ships/${SHIP}/pin`).set("Authorization", bearer()).send({ kind: "trade" }).expect(400);
      await request(app).post(`${BASE}/ships/${SHIP}/cycle`).set("Authorization", bearer()).send({ kind: "trade", target: MARKET, proposal: false, stamp: "x" }).expect(400);
    });

    it("does nothing in shadow", async () => {
      const app = await newApp("shadow");
      await seed();
      for (let i = 0; i < 5; i++) await tick(app);
      expect(stub.calls.filter((c) => c.method === "POST" && c.url.startsWith("/ships/"))).toHaveLength(0);
    });
  });

  describe("the faults found in review of the first round", () => {
    const toSell = async (app: Express) => until(app, async () => (await row()).phase === "TRADE_TRAVEL_TO_SELL");
    const holding = async (fields: Partial<TradeOrder> = {}) => {
      const app = await newApp();
      await seed(fields);
      await toSell(app);
      return app;
    };
    const readNow = (...at: number[]) => { at.forEach((i) => (world.markets[i].readAt = clock.now().toISOString())); };
    const sales = async () => (await events("trade_sell")).map((d) => d.totalPrice);
    const readsAt = (waypoint: string) => world.freshReads.filter((s) => s === waypoint).length;

    it("costs the fuel of the flight mode flown before it buys", async () => {
      // 20 units of distance at 5 credits: 100 in CRUISE, 200 in BURN. The batch gains 150.
      world.ship.nav.flightMode = "BURN";
      world.markets[0].price = world.markets[0].stored = 135;
      await run();
      expect(posts("purchase")).toHaveLength(0);
      expect(await reasons()).toHaveLength(1);
    });

    it("costs the fuel of the flight mode when it looks for another market", async () => {
      // 61 against 60 for 40 units is 40 more. The 40 units of distance there cost 28 in CRUISE and 56 in BURN.
      addThird({ x: 60, sell: 61, sellStored: 61 });
      world.ship.nav.flightMode = "BURN";
      const app = await holding();
      Object.assign(sellMarket(), { sell: 60, sellStored: 60 });
      readNow(1, 2);
      await until(app, over);
      expect(await events("trade_rerouted")).toEqual([]);
    });

    it("sees what its own sales did to the price, with at most two live reads at the stop", async () => {
      addThird({ sell: 140, sellStored: 140 });
      const app = await holding();
      sellMarket().fall = 40;
      readNow(1, 2);
      await until(app, async () => (await events("trade_rerouted")).length === 1);
      expect(readsAt(SELL)).toBeLessThanOrEqual(2);
      readNow(2);
      await until(app, over);
      expect(await sales()).toEqual([1500, 1100, 1400, 1400]);
    });

    it("judges a later batch by its own sales once the reads of the stop are spent", async () => {
      addThird({ sell: 140, sellStored: 140 });
      const app = await holding();
      // 150, 130, 110, then 90: below the 100 paid, and no read is left to see it.
      sellMarket().fall = 20;
      sellMarket().readAt = new Date(0).toISOString();
      readNow(2);
      await until(app, async () => (await events("trade_rerouted")).length === 1);
      expect(await sales()).toEqual([1500, 1300, 1100]);
      expect(readsAt(SELL)).toBe(2);
    });

    it("reads the market again where its own last sale is older than five minutes", async () => {
      const app = await holding();
      sellMarket().readAt = new Date(0).toISOString();
      await until(app, async () => (await events("trade_sell")).length === 3);
      expect(readsAt(SELL)).toBe(2);
      clock.advance(3_600_000);
      await until(app, over);
      expect(readsAt(SELL)).toBe(3);
    });

    it("fills the tank before it looks for another market", async () => {
      addThird({ x: 90, sell: 140, sellStored: 140 });
      const app = await holding();
      world.ship.fuel.current = 25;
      world.reconcile();
      Object.assign(sellMarket(), { sell: 60, sellStored: 60 });
      readNow(1, 2);
      await until(app, over);
      expect((await events("trade_rerouted")).map((d) => d.to)).toEqual([THIRD]);
    });

    describe("a selling market that cannot be read", () => {
      let liveReads = 0;
      /** Live reads of the selling market answer as told, and are counted; the stored row stays as it is. */
      const liveReadsAnswer = (reply: () => { status: number; body: unknown }) => {
        const answering = world.answer;
        liveReads = 0;
        world.answer = (req) => {
          if (!req.url.startsWith(`/waypoints/${SELL}`) || !req.url.includes("forceRefresh=true")) return answering(req);
          liveReads++;
          return reply();
        };
        return () => (world.answer = answering);
      };
      const failing = () => liveReadsAnswer(() => ({ status: 503, body: {} }));
      const stale = () => {
        Object.assign(sellMarket(), { sell: 60, sellStored: 150 });
        sellMarket().readAt = new Date(0).toISOString();
      };
      const anHour = async (app: Express) => {
        for (let i = 0; i < 720; i++) {
          await tick(app);
          // Not `reconcile`, which moves the clock on: 720 ticks are to be one hour.
          if (i % 20 === 19) world.reconcile();
        }
      };
      const row150 = [{ symbol: "IRON_ORE", sellPrice: 150, purchasePrice: 150 }];

      it.each([
        ["no prices at all", () => ({ readAt: clock.now().toISOString(), tradeGoods: [] })],
        ["the old prices and their read time", () => ({ readAt: new Date(0).toISOString(), tradeGoods: row150 })],
      ])(
        "asks once in ten minutes and sells nothing where a live answer has %s",
        async (_name, answered) => {
          const app = await holding();
          stale();
          liveReadsAnswer(() => ({ status: 200, body: { symbol: SELL, exchange: [], ...answered() } }));
          await anHour(app);

          expect(liveReads).toBeGreaterThan(0);
          expect(liveReads).toBeLessThanOrEqual(7);
          expect(posts("sell")).toHaveLength(0);
          expect(await events("mining_tick_error")).toEqual([]);
          expect(await events("trade_no_market_found")).toHaveLength(1);
        },
        120_000
      );

      it("asks once in ten minutes where the read fails, and the operator hears of it", async () => {
        addThird({ sell: 140, sellStored: 140 });
        const app = await holding();
        stale();
        readNow(2);
        const readable = failing();
        await anHour(app);
        await forceAnomalyTick(app);

        expect(liveReads).toBeGreaterThanOrEqual(3);
        expect(liveReads).toBeLessThanOrEqual(7);
        expect((await events("mining_tick_error")).length).toBeLessThanOrEqual(7);
        expect((await pool.query("SELECT type FROM anomaly WHERE type = 'consecutive_failures'")).rows).toHaveLength(1);
        expect(posts("sell")).toHaveLength(0);
        expect(await events("trade_rerouted")).toEqual([]);
        expect(await row()).toMatchObject({ phase: "TRADE_SELL" });

        // Read at last: 60 is below what was paid, so the third market is looked at.
        readable();
        for (let i = 0; i < 130 && (await events("trade_rerouted")).length === 0; i++) {
          await tick(app);
          readNow(2);
        }
        expect(await events("trade_rerouted")).toHaveLength(1);
        expect(posts("sell")).toHaveLength(0);
      }, 120_000);

      /** A stored row that may still decide a sale, and is no longer fresh. */
      const twoMinutesOld = () => (sellMarket().readAt = new Date(clock.now().getTime() - 2 * 60_000).toISOString());

      it("waits ten minutes where the sale itself fails while the market is unread", async () => {
        const app = await holding();
        twoMinutesOld();
        failing();
        world.refused.set("sell", 400);
        for (let i = 0; i < 20; i++) await tick(app);

        expect(posts("sell")).toHaveLength(1);
        expect(liveReads).toBe(1);
      });

      it("counts a live read although the sale after it fails", async () => {
        const app = await holding();
        twoMinutesOld();
        liveReadsAnswer(() => ({
          status: 200,
          body: { symbol: SELL, readAt: clock.now().toISOString(), exchange: [{ symbol: "FUEL" }], tradeGoods: [{ symbol: "IRON_ORE", sellPrice: 150, purchasePrice: 100, tradeVolume: 10 }] },
        }));
        world.refused.set("sell", 400);
        for (let i = 0; i < 10; i++) await tick(app);

        expect(posts("sell").length).toBeGreaterThan(2);
        expect(liveReads).toBe(2);
      });

      it("is sold to on a stored price no older than five minutes", async () => {
        const app = await holding();
        sellMarket().readAt = new Date(clock.now().getTime() - 2 * 60_000).toISOString();
        failing();
        await until(app, over);

        expect(world.unitsSold).toBe(40);
      });
    });

    it("does not decide the next batch on the price of a sale whose answer was lost", async () => {
      addThird({ sell: 140, sellStored: 140 });
      const app = await holding();
      sellMarket().fall = 60;
      readNow(1, 2);
      world.faults.push({ action: "sell", nth: 1, carried: true, status: 503 });
      await until(app, async () => (await events("trade_rerouted")).length === 1);
      expect(world.unitsSold).toBe(10);
    });

    it("sells although the market refuses the refuel", async () => {
      const app = await holding();
      world.refused.set("refuel", 400);
      await until(app, over);
      expect(world.unitsSold).toBe(40);
      expect(await events("trade_finished")).toHaveLength(1);
    });

    it("sells here where the better market is out of reach without the refused fuel", async () => {
      addThird({ x: 90, sell: 140, sellStored: 140 });
      const app = await holding();
      world.refused.set("refuel", 400);
      world.ship.fuel.current = 25;
      world.reconcile();
      Object.assign(sellMarket(), { sell: 60, sellStored: 60 });
      readNow(1, 2);
      await until(app, over);
      expect(await events("trade_rerouted")).toEqual([]);
      expect(world.unitsSold).toBe(40);
    });

    it("buys nothing it cannot fly to the selling market, and hands the ship over after ten minutes", async () => {
      world.ship.fuel.current = 10;
      world.refused.set("refuel", 400);
      const app = await newApp();
      await seed();
      for (let i = 0; i < 130; i++) await tick(app);
      expect(posts("purchase")).toHaveLength(0);
      expect((await events("ship_manual_control_taken")).map((e) => e.reason)).toEqual(["refuel_refused"]);
      expect(await events("refuel_refused")).toHaveLength(1);
      expect(posts("refuel").length).toBeLessThanOrEqual(11);
    });

    it("buys on where the fuel aboard covers the selling market", async () => {
      world.ship.fuel.current = 25;
      world.refused.set("refuel", 400);
      await run();
      expect(world.unitsBought).toBe(40);
      expect(world.unitsSold).toBe(40);
    });

    it("looks for the better market although the market refuses the refuel", async () => {
      addThird({ sell: 140, sellStored: 140 });
      const app = await holding();
      world.refused.set("refuel", 400);
      Object.assign(sellMarket(), { sell: 60, sellStored: 60 });
      readNow(1, 2);
      await until(app, async () => (await events("trade_rerouted")).length === 1);
    });

    it("reports no finished cycle for a hold emptied by hand", async () => {
      const app = await newApp();
      await seed();
      await until(app, async () => (await row()).phase === "TRADE_TRAVEL_TO_SELL");
      world.load(world.ship, 0);
      world.reconcile();
      await until(app, over);
      expect(stub.calls.filter((c) => c.url.startsWith("/earnings/cycles"))).toHaveLength(0);
    });

    it("keeps the task of a first purchase still unclear at the last failure", async () => {
      const app = await newApp();
      await seed();
      await tick(app);
      const answering = world.answer;
      world.answer = (req) => (req.url.includes("/systems/X1-TEST/waypoints") ? { status: 404, body: {} } : answering(req));
      await tick(app);
      await tick(app);
      world.answer = answering;
      expect((await row()).failureCount).toBe(2);
      world.faults.push({ action: "purchase", nth: 1, carried: true, late: true, status: 200, body: "<html>" });
      await until(app, async () => (await events("trade_finished")).length > 0);
      expect(world.unitsSold).toBe(world.unitsBought);
      expect((await events("trade_finished"))[0]).toMatchObject({ units: world.unitsBought });
    });

    it.each(["trade_finished", "trade_loss"])("reports the loss although the write of %s fails once", async (type) => {
      const app = await holding();
      Object.assign(sellMarket(), { sell: 60, sellStored: 60 });
      readNow(1);
      // `pool.query` takes a client by callback; a transaction takes one by promise.
      const connect = pool.connect.bind(pool) as (...a: unknown[]) => unknown;
      let failed = false;
      const wrap = (query: (...a: unknown[]) => unknown) => (...args: unknown[]) => {
        if (failed || !Array.isArray(args[1]) || !args[1].includes(type)) return query(...args);
        failed = true;
        return Promise.reject(new Error("write failed"));
      };
      const direct = pool.query.bind(pool) as (...a: unknown[]) => unknown;
      const wrapped = async () => {
        const client = (await connect()) as PoolClient;
        const query = client.query.bind(client) as (...a: unknown[]) => unknown;
        return { query: wrap(query), release: () => { client.release(); } };
      };
      const spies = [
        jest.spyOn(pool, "query").mockImplementation(wrap(direct)),
        jest.spyOn(pool, "connect").mockImplementation(((callback?: unknown) => (callback === undefined ? wrapped() : connect(callback))) as never),
      ];
      try {
        await until(app, async () => failed && (await row()).asteroidWaypoint === null);
        for (let i = 0; i < 5; i++) await tick(app);
      } finally {
        spies.forEach((s) => { s.mockRestore(); });
      }
      expect(await events("trade_loss")).toHaveLength(1);
    });

    it("looks for a better price after it only had to find a buyer", async () => {
      addThird({ sell: 60, sellStored: 140 });
      world.markets.push(market("X1-TEST-FOURTH", 40, { sell: 145, sellStored: 130 }));
      const app = await holding();
      sellMarket().goods = ["COPPER"];
      sellMarket().readAt = new Date(0).toISOString();
      readNow(2, 3);
      await until(app, over);
      expect((await events("trade_rerouted")).map((d) => d.to)).toEqual([THIRD, "X1-TEST-FOURTH"]);
      expect(await events("trade_loss")).toEqual([]);
    });
  });

  describe("what the reservation and the records hold", () => {
    const toSell = async (app: Express) => until(app, async () => (await row()).phase === "TRADE_TRAVEL_TO_SELL");
    const crash = () => Object.assign(sellMarket(), { sell: 60, sellStored: 60, readAt: clock.now().toISOString() });

    it("leaves what another ship's trade has yet to spend", async () => {
      addThird({ price: 90, stored: 90 });
      world.addShip(SECOND);
      await tasks().save({ ...startTradeTask(await tasks().getOrCreate(SECOND), order({ budget: 3000, buyWaypoint: THIRD })), waitingUntil: new Date(T0.getTime() + 60 * 60_000) });
      world.credits = FLOOR + 1500 + 3000;
      await run();
      expect(world.unitsBought).toBe(15);
    });

    it("holds nothing back once the buying is over", async () => {
      const app = await newApp();
      await seed();
      await toSell(app);
      expect(await new ContractRepo(pool, clock).committedSpend([world.ship])).toBe(0);
    });

    it("sends no second purchase for a confirmed cycle", async () => {
      jest.spyOn(ConfirmedCycles.prototype, "runs").mockReturnValue(true);
      try {
        const app = await newApp();
        await seed();
        await until(app, async () => (await row()).phase === "TRADE_BUY");
        await pool.query("UPDATE ship_task SET bought_cycle = cycle_id WHERE ship_symbol = $1", [SHIP]);
        for (let i = 0; i < 5; i++) await tick(app);
        expect(posts("purchase")).toHaveLength(0);
      } finally {
        jest.restoreAllMocks();
      }
    });

    it("reads the price on the spot before it stops on a guessed one", async () => {
      world.markets[0].rise = 10;
      Object.assign(sellMarket(), { sell: 115, sellStored: 115 });
      const app = await newApp();
      await seed({ minMarginPercent: 0 });
      await until(app, () => posts("purchase").length === 2);
      Object.assign(world.markets[0], { price: 100, rise: 0 });
      await until(app, over);
      expect(world.unitsBought).toBe(40);
    });

    it.each(["purchase", "sell"])("marks a loss as estimated where the answer of a %s was lost", async (action) => {
      const app = await newApp();
      await seed();
      if (action === "sell") {
        await toSell(app);
        crash();
      }
      world.faults.push({ action, nth: 1, carried: true, status: 503 });
      if (action === "purchase") {
        await toSell(app);
        crash();
      }
      await until(app, over);
      expect((await events("trade_loss"))[0]).toMatchObject({ estimated: true });
    });

    it("does not sell at a loss while the other markets cannot be read", async () => {
      addThird({ sell: 140, sellStored: 140 });
      const app = await newApp();
      await seed();
      await toSell(app);
      crash();
      world.markets[2].readAt = clock.now().toISOString();
      const answering = world.answer;
      world.answer = (req) => (req.url.split("?")[0] === "/systems/X1-TEST/markets" ? { status: 503, body: {} } : answering(req));
      for (let i = 0; i < 8; i++) await tick(app);
      expect(posts("sell")).toHaveLength(0);
      world.answer = answering;
      await until(app, over);
      expect((await events("trade_rerouted")).map((d) => d.to)).toEqual([THIRD]);
    });

    it("holds the money of a purchase back from a contract handed out in the same tick", async () => {
      const third = "TRADER-3";
      world.contract.fulfilled = false;
      world.addShip(SECOND);
      world.addShip(third);
      // This ship is idle and can carry nothing: it opens the planner's walk before the trade buys.
      world.ship.cargo.capacity = 0;
      const app = await newApp();
      await tasks().getOrCreate(third);
      await request(app).post(`${BASE}/ships/${third}/manual`).set("Authorization", bearer());
      await seed({ budget: 2000 }, SECOND);
      world.credits = 6000;
      for (let i = 0; i < 10 && (await row(SECOND)).phase !== "TRADE_BUY"; i++) await tick(app);
      await request(app).post(`${BASE}/ships/${third}/autopilot`).set("Authorization", bearer());
      // The contract's goods cost 10,000, the trade pays 1,000 now and may spend 1,000 more.
      world.credits = FLOOR + 11_600;
      await tick(app);
      expect(world.credits).toBe(FLOOR + 10_600);
      expect((await row(third)).taskKind).not.toBe("contract");
    });
  });
});
