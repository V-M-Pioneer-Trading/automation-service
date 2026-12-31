/**
 * @file meta#607, the behaviour: a ship never buys where the whole contract would lose money. It goes to another market,
 * or the contract is put off until a newer price makes it worth finishing. Real scheduler ticks over real Postgres
 * against `testSupport/world.ts`, whose stored market rows can differ from what the market asks on the spot.
 */

import type { Express } from "express";
import type { Pool } from "pg";
import request from "supertest";
import { ContractRepo } from "../contractRepo";
import { startContractTask } from "../contractTask";
import { createPool, migrate } from "../db";
import { autopilotRestored, stopSchedulers } from "../server";
import { isIdle, ShipTaskRepo, type ShipTask } from "../shipTaskRepo";
import { forceFleetTick, stopBackgroundSchedulers } from "../testSupport/appHooks";
import { bearer } from "../testSupport/authTokens";
import { createTestApp } from "../testSupport/createTestApp";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Stub } from "../testSupport/stubServers";
import { CONTRACT, DEST, MARKET, SHIP, T0, World, type WorldMarket } from "../testSupport/world";

const BASE = "/api/automation/v1";
const SECOND = "X1-TEST-SECOND";
const OTHER_CONTRACT = "cmcontract0000000000000002";

// Each tick is a round of HTTP and database work: more than the 5 s default on a loaded machine.
jest.setTimeout(30_000);

describe("never buy at a loss (meta#607)", () => {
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
    await startApp();
  });
  afterEach(async () => {
    world.releaseAll();
    await request(app).post(`${BASE}/autopilot/abort`).set("Authorization", bearer());
    await stopBackgroundSchedulers(app);
    await stub.close();
  });

  const post = (path: string, body?: object) => request(app).post(`${BASE}/${path}`).set("Authorization", bearer()).send(body);
  const startApp = async () => {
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
    await post("autopilot/arm", { mode: "live" });
  };
  /** The old process stops without an abort; the new one restores from the same database. */
  const restart = async () => {
    await stopSchedulers(app);
    await startApp();
  };
  const tick = async (times = 1) => {
    for (let i = 0; i < times; i++) {
      await forceFleetTick(app);
      clock.advance(5000);
    }
  };

  const addMarket = (price: number, stored = price, x = 30): WorldMarket => {
    const market = { symbol: SECOND, x, price, rise: 0, stored, readAt: T0.toISOString() };
    world.markets.push(market);
    return market;
  };
  const record = async (units = 100, fields: { id?: string; operatorAccepted?: boolean } = {}) => {
    const contracts = new ContractRepo(pool, clock);
    await contracts.record({
      contractId: fields.id ?? CONTRACT,
      tradeSymbol: "IRON_ORE",
      destinationWaypoint: DEST,
      unitsRequired: units,
      totalPayment: 91_000,
      status: "accepted",
      expectedProfit: 80_000,
      cycleHours: 1,
      travelDistance: 20,
      procurementMarket: MARKET,
      operatorAccepted: fields.operatorAccepted ?? false,
    });
  };
  /** A contract ship docked at the market, about to buy. */
  const seed = async (units = 100, fields: { operatorAccepted?: boolean; task?: Partial<ShipTask> } = {}) => {
    world.contract.terms.deliver[0].unitsRequired = units;
    await record(units, fields);
    const claimed = await new ContractRepo(pool, clock).claim(CONTRACT);
    if (claimed === null) throw new Error("not claimed");
    const tasks = new ShipTaskRepo(pool, clock);
    await tasks.save({ ...startContractTask(await tasks.getOrCreate(SHIP), claimed), phase: "CONTRACT_PURCHASE", ...fields.task });
  };

  const row = async (id = CONTRACT) => {
    const { rows } = await pool.query<{ status: string; put_off_at: Date | null; put_off_loss: string | null; goods_spent: string; procurement_market: string }>(
      "SELECT * FROM contract WHERE contract_id = $1",
      [id]
    );
    return rows[0];
  };
  const events = async (type: string) =>
    (await pool.query<{ detail: Record<string, unknown> }>("SELECT detail FROM event_log WHERE type = $1 ORDER BY id", [type])).rows.map((r) => r.detail);
  const task = () => new ShipTaskRepo(pool, clock).getOrCreate(SHIP);
  const purchases = () => stub.calls.filter((c) => c.url.endsWith("/purchase")).length;
  const waiting = async () => {
    const res = await request(app).get(`${BASE}/autopilot/contracts`).expect(200);
    return (res.body as { contracts: { contractId: string; waiting: string | null }[] }).contracts.find((c) => c.contractId === CONTRACT)?.waiting;
  };

  it("buys nothing at a stored 10 that is 1,000 on the spot: put off once, with the amount", async () => {
    world.markets[0].price = 1000;
    await seed();

    await tick(60);

    expect(purchases()).toBe(0);
    expect(await row()).toMatchObject({ status: "accepted", goods_spent: "0" });
    expect((await row()).put_off_at).not.toBeNull();
    expect(await events("contract_put_off")).toEqual([
      { shipSymbol: SHIP, contractId: CONTRACT, tradeSymbol: "IRON_ORE", market: MARKET, price: 1000, loss: expect.any(Number) as unknown, unitsAboard: 0 },
    ]);
    const [{ loss }] = await events("contract_put_off");
    // 100 units at 1,000 against 91,000, and the fuel.
    expect(loss).toBeGreaterThanOrEqual(9_000);
    expect(loss).toBeLessThan(10_000);
    expect(Number((await row()).put_off_loss)).toBe(loss);
    expect((await task()).contractId).toBeNull();
    expect(world.freshReads.filter((m) => m === MARKET)).toHaveLength(1);
    expect(await waiting()).toBe("put-off");
  });

  it("goes to the market that still pays, and buys there", async () => {
    world.markets[0].price = 1000;
    addMarket(20);
    await seed();

    await tick(150);

    expect(await events("contract_market_changed")).toEqual([
      expect.objectContaining({ market: MARKET, price: 1000, nextMarket: SECOND }),
    ]);
    expect(await events("contract_put_off")).toEqual([]);
    expect(world.contract.fulfilled).toBe(true);
    expect(world.unitsBought).toBe(100);
    expect((await row()).goods_spent).toBe("2000");
    // One read per stop: the dear one, then each of the three trips to the second.
    expect(world.freshReads).toEqual([MARKET, SECOND, SECOND, SECOND]);
  });

  it.each([["straight through", false], ["restarted at every step", true]])(
    "visits two markets that are both stored cheap and dear once each, then puts off, %s",
    async (_how, restarted) => {
      world.markets[0].price = 1000;
      addMarket(2000, 10);
      await seed();

      for (let i = 0; i < 25; i++) {
        if (restarted) await restart();
        await tick();
      }
      await tick(40);

      expect(purchases()).toBe(0);
      expect(world.freshReads).toEqual([MARKET, SECOND]);
      expect(await events("contract_market_changed")).toHaveLength(1);
      expect(await events("contract_put_off")).toHaveLength(1);
    }
  );

  it("judges the rest after the first batch, when every market has jumped", async () => {
    world.volume = 20;
    const second = addMarket(10);
    await seed();
    await tick();
    expect(world.unitsBought).toBe(20);
    world.markets[0].price = second.price = 2000;
    world.markets[0].stored = 2000;
    world.markets[0].readAt = clock.now().toISOString();

    await tick(60);

    expect(world.unitsBought).toBe(20);
    expect(await events("contract_put_off")).toEqual([expect.objectContaining({ unitsAboard: 20 })]);
    expect((await task()).contractId).toBeNull();
  });

  /** The rest risk of judging later batches on stored reads: a jump nobody stored costs that one batch. */
  it("buys one batch more where only the price on the spot jumped, then stops", async () => {
    world.volume = 20;
    // One load, so one stop: no second live read.
    world.ship.cargo.capacity = 120;
    await seed();
    await tick();
    world.markets[0].price = 2000;

    await tick(60);

    expect(world.unitsBought).toBe(40);
    expect(await events("contract_put_off")).toEqual([expect./* judged at 2,000 and its rise once more */ objectContaining({ price: 3990, unitsAboard: 40 })]);
    expect(world.freshReads).toEqual([MARKET]);
  });

  it("stops when the price rises batch by batch, with no more than one batch's rise lost", async () => {
    world.volume = 10;
    world.markets[0].price = world.markets[0].stored = 500;
    world.markets[0].rise = 200;
    world.ship.cargo.capacity = 120;
    await seed();

    await tick(60);

    const spent = Number((await row()).goods_spent);
    // Batches of 10 at 500, 700, 900, ...: judged at the last price and its rise once more.
    expect(world.unitsBought).toBeGreaterThan(0);
    expect(world.unitsBought).toBeLessThan(100);
    expect(spent).toBeLessThan(91_000 + 10 * 200);
    expect(await events("contract_put_off")).toHaveLength(1);
    expect(world.freshReads).toEqual([MARKET]);
  });

  /**
   * The case for the operator: 40 of 100 units bought at 500, the price then 1,800. Finishing would cost 60 x 1,800 =
   * 108,000 more, 37,000 over the payment of 91,000 with the 20,000 spent. Putting off loses the 20,000 spent, less
   * what the 40 units sell for. Finishing would lose more here; at 1,000 it loses nothing and goes on.
   */
  it.each([
    [1_800, false],
    [1_000, true],
  ])("judges a half bought contract on all of it: the rest at %i", async (price, goesOn) => {
    await seed(100);
    await pool.query("UPDATE contract SET goods_spent = 20000, units_required = 60");
    world.contract.terms.deliver[0].unitsFulfilled = 40;
    world.markets[0].price = world.markets[0].stored = price;

    await tick(40);

    expect(world.unitsBought > 0).toBe(goesOn);
    expect(await events("contract_put_off")).toHaveLength(goesOn ? 0 : 1);
  });

  /** Finishing would lose less than putting off, and is still not bought: the operator's "never at a loss". */
  it("does not buy to lose less: 60,000 spent, 40 units left at 800", async () => {
    await seed(100);
    await pool.query("UPDATE contract SET goods_spent = 60000, units_required = 40");
    world.contract.terms.deliver[0].unitsFulfilled = 60;
    world.markets[0].price = world.markets[0].stored = 800;

    await tick(20);

    expect(purchases()).toBe(0);
    const [{ loss }] = await events("contract_put_off");
    // 91,000 - 60,000 - 32,000 and the fuel: finishing would end about 1,000 short, putting off leaves 60,000 spent.
    expect(loss).toBeGreaterThanOrEqual(1_000);
    expect(loss).toBeLessThan(2_000);
  });

  it("counts goods already aboard as not to be bought", async () => {
    world.load(world.ship, 30);
    world.markets[0].price = world.markets[0].stored = 1_200;
    await seed(40);

    await tick(10);

    // 10 units left at 1,200, not 40.
    expect(world.unitsBought).toBe(10);
    expect(await events("contract_put_off")).toEqual([]);
  });

  it("does not go to a market it cannot deliver from before the deadline", async () => {
    world.markets[0].price = 1000;
    addMarket(10, 10, 5000);
    (world.ship as { engine?: { speed: number } }).engine = { speed: 30 };
    world.contract.terms.deadline = new Date(T0.getTime() + 600_000).toISOString();
    await seed();

    await tick(10);

    expect(await events("contract_market_changed")).toEqual([]);
    expect(await events("contract_put_off")).toHaveLength(1);
  });

  it.each([
    ["found by the autopilot", false],
    ["accepted by hand", true],
  ])("takes a put-off contract %s up again only on a newer price", async (_how, byHand) => {
    world.markets[0].price = 1000;
    await seed(100, { operatorAccepted: byHand });
    await tick(30);
    expect(await events("contract_put_off")).toHaveLength(1);
    expect(world.freshReads).toHaveLength(1);
    const assigned = async () => (await events("planner_assignment")).filter((d) => d.contractId === CONTRACT).length;
    expect(await assigned()).toBe(0);

    // A reading newer than what the ship saw, as a scout would bring.
    clock.advance(3_600_000);
    world.markets[0].price = world.markets[0].stored = 20;
    world.markets[0].readAt = clock.now().toISOString();
    await post("planner/replan");
    await tick(150);

    expect(await assigned()).toBe(1);
    expect(await events("contract_put_off")).toHaveLength(1);
    expect(world.contract.fulfilled).toBe(true);
    expect((await row()).put_off_at).toBeNull();
  });

  it("never takes it up again once the deadline allows no trip", async () => {
    world.markets[0].price = 1000;
    (world.ship as { engine?: { speed: number } }).engine = { speed: 30 };
    world.contract.terms.deadline = new Date(T0.getTime() + 3_600_000).toISOString();
    await seed();
    await tick(10);
    clock.advance(3_590_000);
    world.markets[0].price = world.markets[0].stored = 20;
    world.markets[0].readAt = clock.now().toISOString();

    await post("planner/replan");
    await tick(10);

    expect(purchases()).toBe(0);
    expect((await task()).contractId).toBeNull();
    expect((await row()).status).toBe("accepted");
  });

  it("puts one of two contracts off and works the other", async () => {
    world.markets[0].price = world.markets[0].stored = 500;
    world.addOffer(OTHER_CONTRACT);
    world.offers[0].accepted = true;
    world.offers[0].terms.deliver[0].unitsRequired = 40;
    await record(40, { id: OTHER_CONTRACT });
    await seed(100);
    await pool.query("UPDATE contract SET goods_spent = 80000 WHERE contract_id = $1", [CONTRACT]);

    await tick(80);

    expect(await events("contract_put_off")).toEqual([expect.objectContaining({ contractId: CONTRACT })]);
    expect((await row(OTHER_CONTRACT)).status).toBe("fulfilled");
    expect(world.unitsBought).toBe(40);
  });

  it("reads the market again after a refused purchase, and judges that price", async () => {
    await seed();
    world.faults.push({ action: "purchase", status: 400 });
    await tick();
    world.markets[0].price = 2000;

    await tick(20);

    expect(world.unitsBought).toBe(0);
    expect(world.freshReads).toEqual([MARKET, MARKET]);
    expect(await events("contract_put_off")).toHaveLength(1);
  });

  it("books a lost purchase first, then judges the rest with it", async () => {
    world.volume = 40;
    world.markets[0].price = world.markets[0].stored = 800;
    world.faults.push({ action: "purchase", carried: true, late: true });
    await seed(100);
    await tick(2);
    world.markets[0].price = world.markets[0].stored = 1_200;
    clock.advance(200_000);
    world.reconcile();

    await tick(20);

    // 32,000 spent and 60 units at 1,200 is 104,000.
    expect(world.unitsBought).toBe(40);
    expect(await events("contract_put_off")).toHaveLength(1);
  });

  it("buys nothing where the market shows no price for the good", async () => {
    world.unpriced = true;
    await seed();

    await tick(10);

    expect(purchases()).toBe(0);
    expect(await events("contract_put_off")).toEqual([expect.objectContaining({ price: null, loss: null })]);
    expect(world.freshReads).toEqual([MARKET]);
  });

  it("does not accept an offer that would be put off at once, whatever the threshold", async () => {
    await pool.query("UPDATE knob SET value = -1000000 WHERE name = 'contract.minProfitThreshold'");
    world.contract.accepted = false;
    world.markets[0].price = world.markets[0].stored = 2_000;

    await post("planner/replan");
    await tick(5);

    expect((await row()).status).toBe("declined");
    expect(stub.calls.filter((c) => c.url.endsWith("/accept"))).toEqual([]);
  });

  it("offers a put-off contract to no ship while it is a loss, and again once it pays", async () => {
    world.markets[0].price = 1000;
    await seed();
    await tick(10);
    await post("autopilot/arm", { mode: "shadow" });
    const options = async () => {
      const res = await request(app).get(`${BASE}/planner/evaluation`).query({ ships: SHIP }).set("Authorization", bearer()).expect(200);
      return (res.body as { evaluations: { options: { kind: string }[] }[] }).evaluations[0].options.filter((o) => o.kind === "contract");
    };
    expect(await options()).toEqual([]);

    clock.advance(60_000);
    world.markets[0].stored = 20;
    world.markets[0].readAt = clock.now().toISOString();

    expect(await options()).toHaveLength(1);
    expect(isIdle(await task())).toBe(true);
  });
});
