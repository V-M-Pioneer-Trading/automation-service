/**
 * @file meta#483: a trading trip buys one good at one market and sells it at another. Nothing starts one yet, so the
 * tests write its row. Real scheduler ticks, routes and Postgres against the stub game.
 */

import type { Express } from "express";
import type { Pool } from "pg";
import request from "supertest";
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
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Recorded, type Stub } from "../testSupport/stubServers";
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
    minProfit: 1,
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
      await run({ minProfit: 0 });
      await nothingBought();
    });

    it("buys nothing below the minimum per batch", async () => {
      await run({ minProfit: 501 });
      await nothingBought();
    });

    it("counts the fuel to the selling market against the first batch", async () => {
      // A batch of one unit gains 1 and the flight of 20 costs more.
      world.markets[0].price = 149;
      world.volume = 1;
      await run({ minProfit: 0 });
      await nothingBought();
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
      world.refused.set("purchase", 500);
      for (let i = 0; i < 400 && (await row()).phase === "TRADE_BUY"; i++) {
        await tick(app);
        reconcile();
      }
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
      await until(app, () => posts("dock").length >= 0);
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
});
