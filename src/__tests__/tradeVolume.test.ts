/**
 * @file No purchase and no sale is larger than the market's trade volume, and a decline for the reserve floor says so
 * (meta#472): on the scheduler, tick by tick, against one stub game whose market has a trade volume.
 */

import type { Express } from "express";
import type { Pool } from "pg";
import request from "supertest";
import { ContractRepo } from "../contractRepo";
import { startContractTask } from "../contractTask";
import { createPool, migrate } from "../db";
import type { ShipSnapshot } from "../gameClients";
import { startMiningTask } from "../miningTask";
import { ShipTaskRepo, type ShipTask } from "../shipTaskRepo";
import { forceFleetTick, stopBackgroundSchedulers } from "../testSupport/appHooks";
import { bearer } from "../testSupport/authTokens";
import { createTestApp } from "../testSupport/createTestApp";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Recorded, type Stub } from "../testSupport/stubServers";
import { BELT, CONTRACT, DEST, MARKET, SHIP, T0, World, type Answer } from "../testSupport/world";

const BASE = "/api/automation/v1";
const GOOD = "IRON_ORE";

/** The world's one market with a trade volume: a larger trade is refused. */
class Game {
  /** Undefined: the market's rows carry none. */
  volume: number | undefined = 10;
  price = 10;
  /** What a unit really costs, where it is not the listed price. */
  charged: number | null = null;
  credits = 1_000_000;
  /** The market as the live read answers it, when the stored row lags behind. */
  liveVolume: number | null = null;
  /** When the stored row says it was read; undefined: it does not say, and a contract ship reads live. */
  readAt: string | undefined;
  /** Purchases the game takes before it refuses every further one. */
  purchasesTaken = Infinity;
  /** The next answer of `action` is lost after the game did it, and the copy never learns of it. */
  drop: string | null = null;
  /** As `drop`, but the copy does learn of it: the answer is lost on the way back to this service. */
  lose: string | null = null;
  /** A further good the market buys. */
  extra: string | null = null;
  constructor(readonly world: World) {}

  answer = (req: Recorded): Answer => {
    const [url] = req.url.split("?");
    if (url === "/copy/agent") return { status: 200, body: { credits: this.credits } };
    if (url === "/systems/X1-TEST/markets") {
      const row = this.answer({ ...req, url: `/waypoints/${MARKET}/market` }) as { body: unknown };
      return { status: 200, body: { markets: [row.body] } };
    }
    if (url.startsWith("/waypoints/")) {
      // A forced read is stored, as navigation-service does.
      if (req.url.includes("?") && this.liveVolume !== null) this.volume = this.liveVolume;
      const live = req.headers.authorization !== undefined;
      const tradeVolume = live && this.liveVolume !== null ? this.liveVolume : this.volume;
      return {
        status: 200,
        body: {
          symbol: MARKET,
          readAt: this.readAt,
          exchange: [{ symbol: "FUEL" }],
          tradeGoods: [GOOD, ...(this.extra === null ? [] : [this.extra])].map((symbol) => ({
            symbol,
            sellPrice: 50,
            purchasePrice: this.price,
            ...(tradeVolume === undefined ? {} : { tradeVolume }),
          })),
        },
      };
    }
    const action = url.slice(`/ships/${SHIP}/`.length);
    if (req.method === "POST" && (action === "purchase" || action === "sell")) {
      const { units } = JSON.parse(req.body) as { units: number };
      const limit = this.liveVolume ?? this.volume ?? Infinity;
      const after = this.world.ship.cargo.units + (action === "purchase" ? units : -units);
      if (action === "purchase" && this.purchasesTaken-- <= 0) return { status: 400, body: { error: { message: "refused" } } };
      if (units > limit || after < 0 || after > this.world.ship.cargo.capacity) {
        return { status: 400, body: { error: { message: "refused" } } };
      }
      if (this.drop === action) {
        this.drop = null;
        return { status: 504, body: { error: { message: "no answer" } } };
      }
      const { cargo } = this.world.ship;
      const good = (JSON.parse(req.body) as { symbol: string }).symbol;
      const played = good === this.extra ? sellExtra(cargo, good, units) : this.world.answer(req);
      const total = units * (action === "purchase" ? (this.charged ?? this.price) : 50);
      if (action === "purchase") this.credits -= total;
      if (this.lose === action) {
        this.lose = null;
        return { status: 504, body: { error: { message: "no answer" } } };
      }
      return { ...played, body: { data: { transaction: { totalPrice: total } } } };
    }
    return this.world.answer(req);
  };
}

/** The world's ship knows one good only; this takes a sale of another out of the hold. */
function sellExtra(cargo: World["ship"]["cargo"], good: string, units: number): Answer {
  cargo.inventory = cargo.inventory.map((i) => (i.symbol === good ? { ...i, units: i.units - units } : i)).filter((i) => i.units > 0);
  cargo.units -= units;
  return { status: 200, body: {} };
}

describe("trade volume (meta#472)", () => {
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
    await post("arm", { mode: "live" });
  });
  afterEach(async () => {
    await post("abort");
    await stopBackgroundSchedulers(app);
    await stub.close();
  });

  const post = (path: string, body?: object) => request(app).post(`${BASE}/autopilot/${path}`).set("Authorization", bearer()).send(body);
  const tasks = () => new ShipTaskRepo(pool, clock);
  const contracts = () => new ContractRepo(pool, clock);
  const row = async (): Promise<ShipTask> => {
    const task = await tasks().get(SHIP);
    if (task === null) throw new Error("no row");
    return task;
  };
  const seedContract = async (unitsRequired = 100) => {
    world.contract.terms.deliver[0].unitsRequired = unitsRequired;
    await contracts().record({
      contractId: CONTRACT,
      tradeSymbol: GOOD,
      destinationWaypoint: DEST,
      unitsRequired,
      totalPayment: 91_000,
      status: "accepted",
      expectedProfit: 80_000,
      cycleHours: 1,
      travelDistance: 40,
      procurementMarket: MARKET,
      operatorAccepted: false,
    });
    const claimed = await contracts().claim(CONTRACT);
    if (claimed === null) throw new Error("not claimed");
    await tasks().save(startContractTask(await tasks().getOrCreate(SHIP), claimed, world.ship as ShipSnapshot));
  };
  const sent = (action: string) => stub.calls.filter((c) => c.method === "POST" && c.url === `/ships/${SHIP}/${action}`);
  const units = (action: string) => sent(action).map((c) => (JSON.parse(c.body) as { units: number }).units);
  const posts = () => stub.calls.filter((c) => c.method === "POST").length;
  /** Ticks until `done`, at most `count`; no tick sends more than one action. */
  const run = async (count: number, done: () => boolean = () => false) => {
    for (let i = 0; i < count && !done(); i++) {
      clock.advance(2_000);
      const before = posts();
      await forceFleetTick(app);
      // A cycle's finish report is no game call.
      const after = stub.calls.filter((c) => c.method === "POST").slice(before);
      expect(after.filter((c) => c.url !== "/earnings/cycles").length).toBeLessThanOrEqual(1);
    }
  };
  const delivered = () => world.contract.terms.deliver[0].unitsFulfilled;
  const eventDetails = async (type: string) =>
    (await pool.query<{ detail: Record<string, unknown> }>("SELECT detail FROM event_log WHERE type = $1 ORDER BY id", [type])).rows.map((r) => r.detail);

  it("buys a load in batches of the trade volume, one a tick, under one work cycle", async () => {
    await seedContract();

    await run(30, () => delivered() === 40);

    expect(units("purchase")).toEqual([10, 10, 10, 10]);
    expect(new Set(sent("purchase").map((c) => c.headers["x-work-cycle"])).size).toBe(1);
  });

  it("buys what is left in a smaller last batch", async () => {
    await seedContract(25);

    await run(30, () => world.contract.fulfilled);

    expect(units("purchase")).toEqual([10, 10, 5]);
    expect(delivered()).toBe(25);
  });

  it("buys in one go when the market shows no trade volume", async () => {
    game.volume = undefined;
    await seedContract();

    await run(10, () => delivered() > 0);

    expect(units("purchase")).toEqual([40]);
  });

  it("learns a smaller volume at the next stop where the stored row is behind: a refusal reads nothing", async () => {
    await seedContract(20);
    // A row that keeps the live read of the stop, so the next batch is judged by it.
    game.readAt = "2999-01-01T00:00:00Z";
    // The market sells less at a time from after the live read of the stop (meta#607).
    await run(30, () => units("purchase").length === 1);
    game.liveVolume = 5;

    await run(30, () => world.contract.fulfilled);

    // Refused twice on the stop's volume, then what is aboard is delivered; the next stop reads the 5.
    expect(units("purchase")).toEqual([10, 10, 10, 5, 5]);
    expect(delivered()).toBe(20);
  });

  describe("the reserve floor", () => {
    // Default credit.reserveFloor 5000; a batch of 10 costs 100.
    it("goes on with what is aboard when the next batch would break it", async () => {
      game.credits = 5_250;
      await seedContract();

      await run(30, () => delivered() > 0);

      expect(units("purchase")).toEqual([10, 10]);
      expect(delivered()).toBe(20);
      expect(await eventDetails("contract_purchase_skipped")).toEqual([expect.objectContaining({ reason: "reserve floor" })]);
    });

    it("counts the price the last batch really paid", async () => {
      game.credits = 5_500;
      game.charged = 30;
      await seedContract();

      await run(30, () => delivered() > 0);

      // 5500 - 300 = 5200: the listed price (100) would pass, the paid one (300) does not.
      expect(units("purchase")).toEqual([10]);
      expect(delivered()).toBe(10);
    });

    it("gives the contract back, once, when not even the first batch fits", async () => {
      game.credits = 5_050;
      await seedContract();

      await run(30);

      expect(units("purchase")).toEqual([]);
      expect((await contracts().get(CONTRACT))?.status).toBe("accepted");
      expect(await eventDetails("contract_reserve_floor")).toHaveLength(1);
    });
  });

  describe("a lost purchase answer", () => {
    it.each([
      ["the first batch", 0],
      ["a later batch", 1],
    ])("never buys the same units twice, %s", async (_name, answered) => {
      await seedContract(30);
      await run(30, () => units("purchase").length === answered);
      game.lose = "purchase";

      await run(40, () => world.contract.fulfilled);

      expect(units("purchase").reduce((n, u) => n + u, 0)).toBe(30);
      expect(delivered()).toBe(30);
    });

    it("sends nothing more in the trip while the copy does not show the goods", async () => {
      await seedContract(30);
      game.drop = "purchase";

      await run(30);

      expect(units("purchase")).toEqual([10]);
    });
  });

  it("delivers what is aboard when the game keeps refusing the next batch", async () => {
    game.purchasesTaken = 2;
    await seedContract();

    await run(30, () => delivered() > 0);

    expect(delivered()).toBe(20);
    expect(await eventDetails("contract_purchase_skipped")).toEqual([expect.objectContaining({ reason: "purchase refused" })]);
  });

  it("goes on buying batch by batch in a confirmed cycle", async () => {
    await post("abort");
    await post("arm", { mode: "shadow" });
    await seedContract();
    const res = await request(app).get(`${BASE}/planner/evaluation`).query({ ships: SHIP }).set("Authorization", bearer());
    const [{ proposal, stamp }] = (res.body as { evaluations: { proposal: object; stamp: string }[] }).evaluations;
    await request(app).post(`${BASE}/autopilot/ships/${SHIP}/cycle`).set("Authorization", bearer()).send({ ...proposal, proposal: true, stamp }).expect(200);

    await run(30, () => delivered() > 0);

    expect(units("purchase")).toEqual([10, 10, 10, 10]);
    expect(delivered()).toBe(40);
  });

  it("sells a contract ship's other goods in batches before it buys", async () => {
    world.ship.cargo.inventory = [{ symbol: "COPPER", units: 25 }];
    world.ship.cargo.units = 25;
    game.extra = "COPPER";
    await seedContract(10);

    await run(20, () => units("purchase").length > 0);

    expect(units("sell")).toEqual([10, 10, 5]);
  });

  it("counts the purchases a new contract takes, and says when it declines for the reserve floor", async () => {
    game.credits = 100;
    world.contract.accepted = false;

    await run(2);

    const [evaluated] = await eventDetails("contract_evaluated");
    expect(evaluated).toMatchObject({ accepted: false, reason: "reserve-floor", trips: 3, purchases: 10 });
    const list = await request(app).get(`${BASE}/autopilot/contracts`).expect(200);
    expect((list.body as { contracts: unknown[] }).contracts).toEqual([expect.objectContaining({ status: "declined", reason: "reserve-floor" })]);
  });

  it("sells a hold in batches of the trade volume", async () => {
    world.load(world.ship, 25);
    const task = startMiningTask(await tasks().getOrCreate(SHIP), BELT);
    await tasks().save({ ...task, phase: "SELL", tradeSymbol: GOOD, marketWaypoint: MARKET });

    await run(10, () => world.ship.cargo.units === 0);

    expect(units("sell")).toEqual([10, 10, 5]);
    expect((await eventDetails("mining_sell")).map((d) => d.units)).toEqual([10, 10, 5]);
    expect((await row()).cycleRevenue).toBe(1250);
  });

  it("never sells more than is aboard after a lost sale answer", async () => {
    world.load(world.ship, 25);
    const task = startMiningTask(await tasks().getOrCreate(SHIP), BELT);
    await tasks().save({ ...task, phase: "SELL", tradeSymbol: GOOD, marketWaypoint: MARKET });
    game.lose = "sell";

    await run(10, () => world.ship.cargo.units === 0);

    expect(units("sell")).toEqual([10, 10, 5]);
    // The lost batch is booked once the hold shows it (meta#606).
    expect((await row()).cycleRevenue).toBe(1250);
  });
});
