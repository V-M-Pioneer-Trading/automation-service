/**
 * @file meta#607, the figures: what a contract's goods cost so far, and which markets are worth the rest. Nothing acts
 * on them yet. Purchases run as real scheduler ticks over real Postgres against `testSupport/world.ts`.
 */

import type { Express } from "express";
import type { Pool } from "pg";
import request from "supertest";
import { judgeMarkets, type ContractToJudge, type SeenPrice } from "../contractFigures";
import { ContractRepo } from "../contractRepo";
import { startContractTask } from "../contractTask";
import { createPool, migrate } from "../db";
import type { MarketData, ShipSnapshot } from "../gameClients";
import { autopilotRestored } from "../server";
import { ShipTaskRepo, type ShipTask } from "../shipTaskRepo";
import { writeTradeNote } from "../tradeNote";
import { forceFleetTick, stopBackgroundSchedulers } from "../testSupport/appHooks";
import { bearer } from "../testSupport/authTokens";
import { createTestApp } from "../testSupport/createTestApp";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Stub } from "../testSupport/stubServers";
import { CONTRACT, DEST, MARKET, SHIP, T0, World } from "../testSupport/world";

const BASE = "/api/automation/v1/autopilot";

describe("contract figures (meta#607)", () => {
  describe("which markets are worth buying at", () => {
    const at = (symbol: string, x: number) => ({ symbol, x, y: 0, hasFuelStation: true });
    const points = [at("NEAR", 0), at("FAR", 100), at("DEST", 20), at("OUT", 5000)];
    const market = (symbol: string, price: number, readAt?: string): MarketData => ({
      symbol,
      ...(readAt === undefined ? {} : { readAt }),
      tradeGoods: [{ symbol: "IRON_ORE", sellPrice: 1, purchasePrice: price }],
    });
    const ship = (held = 0, speed = 30): ShipSnapshot =>
      ({
        symbol: SHIP,
        nav: { systemSymbol: "X1", waypointSymbol: "NEAR", status: "DOCKED", flightMode: "CRUISE" },
        fuel: { current: 400, capacity: 400 },
        cargo: { units: held, capacity: 40, inventory: held > 0 ? [{ symbol: "IRON_ORE", units: held }] : [] },
        engine: { speed },
      }) as unknown as ShipSnapshot;
    const contract: ContractToJudge = {
      totalPayment: 10_000,
      goodsSpent: 0,
      tradeSymbol: "IRON_ORE",
      destinationWaypoint: "DEST",
      owed: 40,
      deadline: "2027-01-01T00:00:00Z",
    };
    const judge = (markets: MarketData[], change: Partial<ContractToJudge> = {}, from = ship(), seen: Record<string, SeenPrice> = {}) =>
      judgeMarkets({
        contract: { ...contract, ...change },
        ship: from,
        markets,
        seen,
        routeWaypoints: points,
        fuelCreditsPerUnitDistance: 5,
        now: T0,
      });

    it("counts the payment less what was spent, the units left and the fuel of the trip, best first", () => {
      // NEAR: 20 units of fuel, FAR: 100 there and 80 to the delivery point.
      expect(judge([market("FAR", 100), market("NEAR", 100)])).toMatchObject([
        { waypoint: "NEAR", price: 100, result: 10_000 - 4_000 - 100 },
        { waypoint: "FAR", price: 100, result: 10_000 - 4_000 - 900 },
      ]);
      expect(judge([market("NEAR", 100)], { goodsSpent: 3_000 })).toMatchObject([{ result: 2_900 }]);
      expect(judge([market("NEAR", 100)], {}, ship(30))).toMatchObject([{ result: 10_000 - 1_000 - 100 }]);
    });

    it("leaves out a market that would lose, or only break even", () => {
      expect(judge([market("NEAR", 248)])).toHaveLength(0); // 10,000 - 9,920 - 100 = -20
      expect(judge([market("NEAR", 100)], { goodsSpent: 5_900 })).toHaveLength(0);
      expect(judge([market("NEAR", 100)], { goodsSpent: 5_899 })).toHaveLength(1);
    });

    it("takes a price seen on the spot until the market is read later than it was seen", () => {
      const seen = { NEAR: { price: 1_000, at: "2026-06-01T00:00:00Z" } };
      for (const stored of [market("NEAR", 100), market("NEAR", 100, "2026-05-01T00:00:00Z"), market("NEAR", 100, "2026-06-01T00:00:00Z")]) {
        expect(judge([stored], {}, ship(), seen)).toHaveLength(0);
      }
      expect(judge([market("NEAR", 100, "2026-06-01T00:00:01Z")], {}, ship(), seen)).toMatchObject([{ price: 100 }]);
      expect(judge([market("NEAR", 100)], {}, ship(), { NEAR: { price: 10, at: T0.toISOString() } })).toMatchObject([{ price: 10 }]);
    });

    const after = (seconds: number) => ({ deadline: new Date(T0.getTime() + seconds * 1000).toISOString() });
    const flying = (flightMode: string, from = ship()): ShipSnapshot => ({ ...from, nav: { ...from.nav, flightMode } });

    it("counts the flight to the market in the deadline, in the ship's mode", () => {
      // FAR: 100 there and 80 to the delivery point, at speed 30: 98 s and 82 s. In BURN: 57 s and 48 s.
      expect(judge([market("FAR", 100)], after(181))).toHaveLength(1);
      expect(judge([market("FAR", 100)], after(180))).toHaveLength(0);
      expect(judge([market("FAR", 100)], after(106), flying("BURN"))).toHaveLength(1);
      expect(judge([market("FAR", 100)], after(105), flying("BURN"))).toHaveLength(0);
    });

    it("flies one load more where other goods take room", () => {
      const half = { ...ship(), cargo: { units: 20, capacity: 40, inventory: [{ symbol: "COPPER", units: 20 }] } };
      expect(judge([market("NEAR", 100)], after(33))).toHaveLength(1);
      // 40 units in a hold of 20: there, back and there again, 3 flights of 32 s.
      expect(judge([market("NEAR", 100)], after(96), half)).toHaveLength(0);
      expect(judge([market("NEAR", 100)], after(97), half)).toHaveLength(1);
    });

    it("takes the delivery time of the planned way, over its refuel stop", () => {
      const off = [at("NEAR", 0), at("DEST", 120), { symbol: "STOP", x: 60, y: 60, hasFuelStation: true }];
      const low = { ...ship(0, 10), fuel: { current: 100, capacity: 100 } };
      const judged = (seconds: number) =>
        judgeMarkets({ contract: { ...contract, ...after(seconds) }, ship: low, markets: [market("NEAR", 100)], seen: {}, routeWaypoints: off, fuelCreditsPerUnitDistance: 0, now: T0 });
      // Over the stop it is about 170, 440 s; the straight line, 120, would say 315 s.
      expect(judged(400)).toHaveLength(0);
      expect(judged(450)).toHaveLength(1);
    });

    it.each([
      ["not sold there", { notSold: true }],
      ["a price stored as null", { price: null }],
    ])("never takes %s for free", (_what, seen) => {
      const at = "2026-06-01T00:00:00Z";
      expect(judge([market("NEAR", 100)], {}, ship(), { NEAR: { ...seen, at } as SeenPrice })).toHaveLength(0);
      expect(judge([market("NEAR", 100, "2026-06-01T00:00:01Z")], {}, ship(), { NEAR: { ...seen, at } as SeenPrice })).toHaveLength(1);
    });

    // NEAR: 40 units, 20 of fuel, 100 credits of it.
    it.each([
      ["nothing is bought yet: the whole contract, break even included", { goodsSpent: 0 }, 1],
      ["goods were bought: the rest against what is still to come, not the whole", { goodsSpent: 1, onFulfilled: 4_101 }, 1],
      ["goods were bought and the rest costs exactly what is still to come", { goodsSpent: 1, onFulfilled: 4_100 }, 0],
      ["goods were bought and the row does not know what is still to come", { goodsSpent: 1 }, 0],
    ])("judges where %s", (_what, figures, kept) => {
      expect(judge([market("NEAR", 100)], { totalPayment: 4_101, ...figures })).toHaveLength(kept);
    });

    it("never takes a stored row without a price for free", () => {
      expect(judge([market("NEAR", null as unknown as number)])).toHaveLength(0);
    });

    it("leaves out a market that does not sell the good, or that the ship cannot fly to", () => {
      expect(judge([{ symbol: "NEAR" }, market("OUT", 1), market("ELSEWHERE", 1)])).toHaveLength(0);
    });

    it("leaves out a market the ship cannot deliver from in time", () => {
      // NEAR: one flight of 20 at speed 30 takes 32 s.
      const deadline = (seconds: number) => ({ deadline: new Date(T0.getTime() + seconds * 1000).toISOString() });
      expect(judge([market("NEAR", 100)], deadline(33))).toHaveLength(1);
      expect(judge([market("NEAR", 100)], deadline(32))).toHaveLength(0);
      expect(judge([market("FAR", 100)], deadline(33))).toHaveLength(0);
      // Two loads fly there and back once more.
      expect(judge([market("NEAR", 100)], { ...deadline(90), owed: 80 })).toHaveLength(0);
      expect(judge([market("NEAR", 100)], deadline(1), ship(0, 0) /* a speed nobody said */)).toHaveLength(1);
      expect(judge([market("NEAR", 100)], { deadline: "not a date" })).toHaveLength(0);
    });
  });

  describe("what a contract's goods cost", () => {
    let pool: Pool;
    let clock: FakeClock;
    let world: World;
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
      clock = new FakeClock(T0);
      world = new World(clock);
      stub = await startStub((req) => world.answer(req));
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
      await arm();
    });
    afterEach(async () => {
      world.releaseAll();
      await request(app).post(`${BASE}/abort`).set("Authorization", bearer());
      await stopBackgroundSchedulers(app);
      await stub.close();
    });

    const arm = () => request(app).post(`${BASE}/arm`).set("Authorization", bearer()).send({ mode: "live" });
    const tick = async (times = 1) => {
      for (let i = 0; i < times; i++) {
        await forceFleetTick(app);
        clock.advance(5000);
      }
    };
    const spent = async (): Promise<number> =>
      Number((await pool.query<{ goods_spent: string }>("SELECT goods_spent FROM contract WHERE contract_id = $1", [CONTRACT])).rows[0].goods_spent);
    const reconcile = () => {
      clock.advance(200_000);
      world.reconcile();
    };

    /** A contract ship docked at the market, about to buy; the world charges 10 a unit. */
    const seed = async (units: number, fields: Partial<ShipTask> = {}, operatorAccepted = false) => {
      world.contract.terms.deliver[0].unitsRequired = units;
      const contracts = new ContractRepo(pool, clock);
      await contracts.record({
        contractId: CONTRACT,
        tradeSymbol: "IRON_ORE",
        destinationWaypoint: DEST,
        unitsRequired: units,
        totalPayment: 91_000,
        status: "accepted",
        expectedProfit: 80_000,
        cycleHours: 1,
        travelDistance: 40,
        procurementMarket: MARKET,
        operatorAccepted,
      });
      const claimed = await contracts.claim(CONTRACT);
      if (claimed === null) throw new Error("not claimed");
      const tasks = new ShipTaskRepo(pool, clock);
      await tasks.save({ ...startContractTask(await tasks.getOrCreate(SHIP), claimed), phase: "CONTRACT_PURCHASE", ...fields });
    };

    it.each([
      ["found by the autopilot", false],
      ["accepted by hand", true],
    ])("adds up every batch and every trip of a contract %s", async (_how, byHand) => {
      world.volume = 20;
      await seed(100, {}, byHand);

      await tick(60);

      expect(world.unitsBought).toBe(100);
      expect(await spent()).toBe(1_000);
    });

    it.each([
      ["carried out", true, 400],
      ["not carried out, then bought", false, 400],
    ])("books a purchase whose answer was lost once: %s", async (_how, carried, expected) => {
      world.volume = 40;
      await seed(40);
      world.faults.push({ action: "purchase", carried, late: true });
      await tick(3);
      expect(await spent()).toBe(0);

      reconcile();
      await tick(10);

      expect(world.unitsBought).toBe(40);
      expect(await spent()).toBe(expected);
    });

    it("books a purchase whose result was discarded by an abort, once", async () => {
      world.volume = 40;
      await seed(40);
      const release = world.hold("purchase");
      const running = forceFleetTick(app);
      while (stub.calls.every((c) => !c.url.endsWith("/purchase"))) await new Promise((r) => setImmediate(r));
      const aborted = request(app).post(`${BASE}/abort`).set("Authorization", bearer()).then((r) => r);
      // The abort is in force before the game answers.
      while (((await request(app).get(`${BASE}/status`)).body as { status: string }).status !== "aborted") await new Promise((r) => setImmediate(r));
      release();
      await Promise.all([running, aborted]);
      expect(await spent()).toBe(0);

      await arm();
      await tick(10);

      expect(await spent()).toBe(400);
    });

    it("books a lost purchase of a ship taken by hand meanwhile", async () => {
      world.volume = 40;
      await seed(40);
      world.faults.push({ action: "purchase", carried: true, late: true });
      await tick();
      await request(app).post(`${BASE}/ships/${SHIP}/manual`).set("Authorization", bearer()).expect(200);

      reconcile();
      await tick(3);

      expect(await spent()).toBe(400);
    });

    it("counts no lost sale as spent", async () => {
      await seed(40);
      // A contract's sale of other goods, carried out and unanswered: nothing of COPPER is aboard any more.
      const note = { action: "sell", good: "COPPER", units: 5, waypoint: MARKET, heldBefore: 5, price: 10, contractId: CONTRACT, cycleId: null, more: false };
      await writeTradeNote(pool, SHIP, { ...note, action: "sell", sentAt: clock.now().toISOString() });

      reconcile();
      await tick();

      expect((await pool.query("SELECT 1 FROM event_log WHERE type = 'trade_unclear_settled' AND detail->>'happened' = 'true'")).rowCount).toBe(1);
      expect(await spent()).toBe(0);
    });

    it("keeps what was spent when the contract goes back and is taken again", async () => {
      await seed(40);
      await tick(2);
      expect(await spent()).toBe(400);

      const contracts = new ContractRepo(pool, clock);
      await contracts.release(CONTRACT, 0);
      await contracts.claim(CONTRACT);

      expect(await spent()).toBe(400);
    });
  });
});
