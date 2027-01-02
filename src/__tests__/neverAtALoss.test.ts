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
import { fuelAtFive, resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Stub } from "../testSupport/stubServers";
import { CONTRACT, DEST, MARKET, SHIP, T0, World, type WorldMarket } from "../testSupport/world";

const BASE = "/api/automation/v1";
const SECOND = "X1-TEST-SECOND";
const OTHER_CONTRACT = "cmcontract0000000000000002";

// Each tick is a round of HTTP and database work: more than the 5 s default on a loaded machine.
jest.setTimeout(120_000);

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
    await fuelAtFive(pool);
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
      onFulfilled: 90_000,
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
    expect(world.contract.terms.deliver[0].unitsFulfilled).toBe(20);
    expect(await events("contract_put_off")).toEqual([expect.objectContaining({ unitsAboard: 0 })]);
    expect((await task()).contractId).toBeNull();
  });

  /** The rest risk of judging later batches on stored reads: a jump nobody stored costs that one batch. */
  it("buys one batch more where only the price on the spot jumped, then stops", async () => {
    world.volume = 20;
    // One load, so one stop: the second live read only confirms the "no".
    world.ship.cargo.capacity = 120;
    await seed();
    await tick();
    world.markets[0].price = 2000;

    await tick(60);

    expect(world.unitsBought).toBe(40);
    // Guessed at 2,000 and its rise once more, confirmed at 2,000; the goods are delivered, then it is put off.
    expect(await events("contract_put_off")).toEqual([expect.objectContaining({ price: 2000, unitsAboard: 0 })]);
    expect(world.contract.terms.deliver[0].unitsFulfilled).toBe(40);
    expect(world.freshReads).toEqual([MARKET, MARKET, MARKET]);
  });

  it("stops when the price rises batch by batch, with no more than one batch's rise lost", async () => {
    world.volume = 10;
    world.markets[0].price = world.markets[0].stored = 500;
    world.markets[0].rise = 600;
    world.ship.cargo.capacity = 120;
    await seed();

    await tick(60);

    // Batches of 10 at 500, 1,100, 1,700, ...: the rest, judged at the last price and its rise once more, soon costs
    // more than the contract still pays.
    expect(world.unitsBought).toBeGreaterThan(0);
    expect(world.unitsBought).toBeLessThanOrEqual(40);
    expect(world.contract.terms.deliver[0].unitsFulfilled).toBe(world.unitsBought);
    expect(await events("contract_put_off")).toHaveLength(1);
  });

  /** 60 units left after 40: at 1,800 they cost 108,000, more than the 90,000 still to come; at 1,000 they do not. */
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

  /** 100 units, 60 of them bought for 60,000 and delivered; the fuel of one load is left. */
  const halfBought = async (price: number, fields: { operatorAccepted?: boolean } = {}) => {
    await seed(100, { ...fields, task: { unitsDelivered: 60 } });
    await pool.query("UPDATE contract SET goods_spent = 60000");
    world.contract.terms.deliver[0].unitsFulfilled = 60;
    world.markets[0].price = world.markets[0].stored = price;
  };

  it.each([
    ["found by the autopilot", false],
    ["accepted by hand", true],
  ])("finishes a half bought contract %s: the rest costs less than it still pays, though the whole is a loss", async (_how, operatorAccepted) => {
    await halfBought(800, { operatorAccepted });

    await tick(40);

    expect(world.unitsBought).toBe(40);
    expect(world.contract.fulfilled).toBe(true);
  });

  // 40 units against the 90,000 paid on fulfilling, not the 91,000 in all. The fuel is 100.
  it.each([
    [2_246, 40],
    [2_247.5, 0],
  ])("puts a half bought contract off where the rest at %i and the fuel cost what it still pays or more", async (price, units) => {
    await halfBought(price);
    await pool.query("UPDATE knob SET value = 0 WHERE name = 'credit.reserveFloor'");

    await tick(2);

    expect(world.unitsBought).toBe(units);
  });

  it("takes a put-off half bought contract up again once the rest pays", async () => {
    await halfBought(3_000);
    await tick();
    expect(await events("contract_put_off")).toHaveLength(1);
    // 40 units at 2,260 are more than the 90,000 still to come, though within the whole payment.
    world.markets[0].price = world.markets[0].stored = 2_260;
    world.markets[0].readAt = new Date(clock.now().getTime() + 1000).toISOString();
    await post("planner/replan");
    await tick();
    expect((await task()).contractId).toBeNull();
    world.markets[0].price = world.markets[0].stored = 800;
    world.markets[0].readAt = new Date(clock.now().getTime() + 1000).toISOString();

    await post("planner/replan");
    await tick(60);

    expect(world.contract.fulfilled).toBe(true);
    expect(world.unitsBought).toBe(40);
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
    // 100 units at 920 cost more than the 90,000 the first contract still pays; 40 are well within the second's.
    world.markets[0].price = world.markets[0].stored = 920;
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

  it("does not read the market again after a refused purchase: one batch more, then the guess is confirmed", async () => {
    world.volume = 20;
    world.ship.cargo.capacity = 120;
    await seed();
    await tick();
    world.faults.push({ action: "purchase", status: 400 });
    await tick();
    world.markets[0].price = 2000;

    await tick(20);

    expect(world.unitsBought).toBe(40);
    expect(world.contract.terms.deliver[0].unitsFulfilled).toBe(40);
    expect(await events("contract_put_off")).toHaveLength(1);
  });

  it("books a lost purchase first, then judges the rest with it", async () => {
    world.volume = 40;
    world.markets[0].price = world.markets[0].stored = 800;
    world.faults.push({ action: "purchase", carried: true, late: true });
    await seed(100);
    await tick(2);
    world.markets[0].price = world.markets[0].stored = 1_510;
    clock.advance(200_000);
    world.reconcile();

    await tick(20);

    // 60 units at 1,510 cost 90,600: within the payment of 91,000, above the 90,000 left once the booking counts.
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

  it("keeps what an accepted offer pays on fulfilling, for the rest of it to be judged against", async () => {
    world.contract.accepted = false;

    await post("planner/replan");
    await tick();

    expect((await pool.query("SELECT status, on_fulfilled FROM contract")).rows[0]).toMatchObject({ on_fulfilled: "90000" });
    expect((await row()).status).not.toBe("declined");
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

  /** Held back for the only ship: its contract's units still to buy. */
  const heldBack = () =>
    new ContractRepo(pool, clock).committedSpend([{ symbol: SHIP, cargo: { units: 0, capacity: 40, inventory: [] }, nav: { flightMode: "CRUISE" } }], 0);
  /** A contract ship with `delivered` of 100 units already at the destination. */
  const seedDelivered = async (delivered: number, spent = 0) => {
    await seed(100, { task: { unitsDelivered: delivered } });
    await pool.query("UPDATE contract SET goods_spent = $1", [spent]);
    world.contract.terms.deliver[0].unitsFulfilled = delivered;
  };
  const columns = async () =>
    (await pool.query<{ units_required: number; expected_profit: string; procurement_market: string }>("SELECT * FROM contract WHERE contract_id = $1", [CONTRACT])).rows[0];

  it("holds back the units left at the new market's price after a market change", async () => {
    world.markets[0].price = 5000;
    addMarket(1_500);
    // 100 units at 1,500 cost more than the contract still pays; the 40 left do not.
    await seedDelivered(60, 40_000);

    await tick();

    expect(await events("contract_market_changed")).toHaveLength(1);
    expect((await columns()).units_required).toBe(100);
    // 40 units at 1,500, and their share of the fuel.
    expect(await heldBack()).toBeGreaterThanOrEqual(60_000);
    expect(await heldBack()).toBeLessThan(60_500);
  });

  it("releases only what is left when it puts off after a delivered load, and ends the confirmed cycle", async () => {
    world.markets[0].price = world.markets[0].stored = 5000;
    await seedDelivered(60);
    await pool.query("UPDATE ship_task SET confirmed_cycle = 'cycle-1' WHERE ship_symbol = $1", [SHIP]);

    await tick();

    expect((await columns()).units_required).toBe(40);
    expect(await events("cycle_ended")).toEqual([expect.objectContaining({ shipSymbol: SHIP, outcome: "failed" })]);
    expect(await task()).toMatchObject({ contractId: null });
    expect((await task()).stopReadAt ?? null).toBeNull();
  });

  it("counts the fuel: goods that just break even are not bought", async () => {
    world.markets[0].price = world.markets[0].stored = 910;
    await seed();

    await tick(10);

    expect(purchases()).toBe(0);
    expect(await events("contract_put_off")).toHaveLength(1);
  });

  it("reads live again where the stored row is older than the stop's read", async () => {
    world.volume = 20;
    world.ship.cargo.capacity = 120;
    await seed();
    await tick();
    Object.assign(world.markets[0], { price: 2000, readAt: "2025-01-01T00:00:00.000Z" });

    await tick(20);

    expect(world.unitsBought).toBe(20);
    // The stop's first read, the one because the row did not keep it, and one at the stop after the delivery.
    expect(world.freshReads).toEqual([MARKET, MARKET, MARKET]);
  });

  it.each([
    ["when the hold is full", {}],
    ["when the reserve floor ends the stop", { volume: 20, credits: 5_300, chargesPurchases: true }],
  ])("drops the prices of a market stop on leaving it %s", async (_how, given) => {
    Object.assign(world, given);
    await seed();

    await tick(2);
    await tick();

    const left = await task();
    expect(left.phase).not.toBe("CONTRACT_PURCHASE");
    for (const price of [left.paidUnitPrice, left.prevUnitPrice, left.stopReadAt]) expect(price ?? null).toBeNull();
  });

  it("drops the prices of a market stop when the ship is found elsewhere", async () => {
    await seed(100, { task: { paidUnitPrice: 10, stopReadAt: T0 } });
    (world.ship.nav as { waypointSymbol: string }).waypointSymbol = DEST;

    await tick();

    const left = await task();
    expect(left.phase).toBe("CONTRACT_TRAVEL_TO_MARKET");
    for (const price of [left.paidUnitPrice, left.stopReadAt]) expect(price ?? null).toBeNull();
  });

  it("writes the market and figures it takes a put-off contract up with", async () => {
    world.markets[0].price = world.markets[0].stored = 1000;
    await seed();
    await tick();
    addMarket(20);

    await post("planner/replan");
    await tick();

    const taken = await columns();
    expect(taken.procurement_market).toBe(SECOND);
    // 91,000 less 100 units at 20 and the fuel.
    expect(Number(taken.expected_profit)).toBeGreaterThan(88_000);
    expect(Number(taken.expected_profit)).toBeLessThan(89_000);
    expect((await row()).put_off_at).toBeNull();
  });

  /** Puts the contract off, then presses it in Shadow, with `handDelivered` of the 100 units delivered by hand meanwhile. */
  const pressPutOff = async (second: number | null, handDelivered = 0) => {
    world.markets[0].price = world.markets[0].stored = 1000;
    await seed();
    await tick();
    if (second !== null) addMarket(second);
    world.contract.terms.deliver[0].unitsFulfilled = handDelivered;
    await post("autopilot/arm", { mode: "shadow" });
    const res = await request(app).get(`${BASE}/planner/evaluation`).query({ ships: SHIP }).expect(200);
    const [evaluation] = (res.body as { evaluations: { stamp: string }[] }).evaluations;
    return post(`autopilot/ships/${SHIP}/cycle`, { kind: "contract", target: CONTRACT, proposal: false, stamp: evaluation.stamp });
  };

  it("writes the market and figures a press takes a put-off contract up with", async () => {
    expect((await pressPutOff(20)).status).toBe(200);

    expect((await columns()).procurement_market).toBe(SECOND);
    expect(Number((await columns()).expected_profit)).toBeGreaterThan(88_000);
    expect((await row()).put_off_at).toBeNull();
  });

  it("presses on the units the game still owes, as the evaluation offers them", async () => {
    // 100 units at 1,000 are a loss, the 40 left are not.
    expect((await pressPutOff(null, 60)).status).toBe(200);

    expect((await columns()).units_required).toBe(40);
  });

  it("refuses a press on a put-off contract that is still a loss", async () => {
    expect((await pressPutOff(null)).status).toBe(409);
    expect((await row()).status).toBe("accepted");
  });

  it("holds nothing back for a put-off contract when it looks at a new offer", async () => {
    world.markets[0].price = world.markets[0].stored = 5000;
    await seed();
    await tick();
    // Room for the offer, not for the offer and the put-off contract's estimate of 11,000.
    world.credits = 15_000;
    world.markets[0].price = world.markets[0].stored = 10;
    world.markets[0].readAt = "2025-01-01T00:00:00.000Z";
    world.addOffer(OTHER_CONTRACT);

    await post("planner/replan");
    await tick();

    expect((await row(OTHER_CONTRACT)).status).not.toBe("declined");
  });

  it("asks a market whose clock is ahead once: the price seen is never older than its own row", async () => {
    world.markets[0].price = 1000;
    await seed();
    const ahead = new Date(T0.getTime() + 3_600_000).toISOString();
    await stub.close();
    stub = await startStub((req) => {
      // The stored row stays at 10, stamped an hour ahead.
      for (const market of world.markets) Object.assign(market, { stored: 10, readAt: ahead });
      const answer = world.answer(req);
      const body = (answer as { body?: { readAt?: string } }).body;
      if (body?.readAt !== undefined) body.readAt = ahead;
      return answer;
    });
    await stopSchedulers(app);
    await startApp();

    await tick(10);

    expect(await events("contract_market_changed")).toEqual([]);
    expect(await events("contract_put_off")).toHaveLength(1);
    expect(world.freshReads).toEqual([MARKET]);
  });

  it("reads the price again after a lost answer, so a jump costs that one batch", async () => {
    world.volume = 20;
    world.ship.cargo.capacity = 120;
    await seed();
    await tick();
    world.faults.push({ action: "purchase", carried: true, late: true });
    world.markets[0].price = 2000;
    await tick();
    clock.advance(200_000);
    world.reconcile();

    await tick(20);

    expect(world.unitsBought).toBe(40);
    expect(world.freshReads).toEqual([MARKET, MARKET, MARKET]);
    expect(await events("contract_put_off")).toHaveLength(1);
  });

  it("makes one live read per stop while the stored rows cannot be read, then goes on with them", async () => {
    world.markets[0].price = 1000;
    await seed();
    let down = true;
    await stub.close();
    stub = await startStub((req) => (down && req.url.startsWith("/systems/X1-TEST/markets") && !req.url.includes("forceRefresh") ? { status: 503, body: {} } : world.answer(req)));
    await stopSchedulers(app);
    await startApp();

    await tick(20);

    expect(world.freshReads).toEqual([MARKET]);
    expect(purchases()).toBe(0);
    down = false;
    await tick(5);
    expect(await events("contract_put_off")).toHaveLength(1);
    expect(world.freshReads).toEqual([MARKET]);
  });

  it.each([
    ["CRUISE", "accepted"],
    ["BURN", "declined"],
  ])("judges the offer's loss in the mode the ship flies: %s", async (flightMode, status) => {
    await pool.query("UPDATE knob SET value = -1000000 WHERE name = 'contract.minProfitThreshold'");
    (world.ship.nav as { flightMode: string }).flightMode = flightMode;
    world.contract.accepted = false;
    // 90,300 for the goods: the fuel (500 in CRUISE) fits into the 700 left, not the 1,000 of BURN.
    world.markets[0].price = world.markets[0].stored = 903;

    await post("planner/replan");
    await tick(2);

    if (status === "accepted") expect((await row()).status).not.toBe("declined");
    else expect(stub.calls.filter((c) => c.url.endsWith("/accept"))).toEqual([]);
  });

  /** Fix round 2: the figures of the rest, the reads of a stop, and goods aboard. */
  const card = async () => {
    const res = await request(app).get(`${BASE}/autopilot/contracts`).expect(200);
    const list = (res.body as { contracts: { contractId: string; waiting: string | null; expectedProfit: number; expectedCost: number }[] }).contracts;
    return list.find((c) => c.contractId === CONTRACT);
  };
  const figures = async () =>
    (await pool.query<{ expected_profit: string; rest_units: number | null; goods_spent: string }>("SELECT * FROM contract WHERE contract_id = $1", [CONTRACT])).rows[0];
  /** 40 of 100 units left, and they cost 60,000 of the 90,000 still to come; the ship's own market is far too dear. */
  const changedMarket = async () => {
    world.markets[0].price = 5000;
    addMarket(1_500);
    await seedDelivered(60, 40_000);
    await tick();
    expect(await events("contract_market_changed")).toHaveLength(1);
  };

  it("keeps the figures of the rest after a market change, and finishes the contract once it is given back", async () => {
    await changedMarket();
    const kept = await figures();
    expect(Number(kept.expected_profit)).toBeGreaterThan(29_000);
    expect(Number(kept.expected_profit)).toBeLessThanOrEqual(30_000);
    expect(kept.rest_units).toBe(40);

    await post(`autopilot/ships/${SHIP}/manual`);
    await post(`autopilot/ships/${SHIP}/autopilot`);
    const shown = await card();
    expect(shown?.waiting).toBeNull();
    expect(shown?.expectedProfit).toBeGreaterThan(29_000);
    expect(shown?.expectedCost).toBeGreaterThanOrEqual(60_000);
    expect(shown?.expectedCost).toBeLessThan(61_000);

    await post("planner/replan");
    await tick(40);

    expect(world.contract.terms.deliver[0].unitsFulfilled).toBe(100);
    expect(world.unitsBought).toBe(40);
  });

  it("puts a contract given back off, and says so on the card, where no market pays its rest", async () => {
    await changedMarket();
    await post(`autopilot/ships/${SHIP}/manual`);
    await post(`autopilot/ships/${SHIP}/autopilot`);
    for (const market of world.markets) Object.assign(market, { price: 5000, stored: 5000, readAt: clock.now().toISOString() });

    await post("planner/replan");
    await tick(20);

    expect(world.unitsBought).toBe(0);
    const shown = await card();
    expect(shown?.waiting).toBe("put-off");
    // The figures are those of the loss that puts it off: 40 units at 5,000 against 90,000 still to come.
    expect(shown?.expectedCost).toBeGreaterThanOrEqual(200_000);
    expect(shown?.expectedProfit).toBeLessThanOrEqual(-110_000);
  });

  it("stores the figures of the rest with each purchase", async () => {
    world.volume = 20;
    await seed();

    await tick();

    const kept = await figures();
    expect(kept.rest_units).toBe(80);
    expect(Number(kept.expected_profit)).toBeGreaterThan(88_000);
    expect(Number(kept.expected_profit)).toBeLessThanOrEqual(89_200);
  });

  const liveReads = () => stub.calls.filter((c) => c.url.includes("forceRefresh=true")).length;
  const answering = async (override: (url: string) => { status: number; body: unknown } | undefined) => {
    await stub.close();
    stub = await startStub((req) => override(req.url) ?? world.answer(req));
    await stopSchedulers(app);
    await startApp();
  };

  it.each([
    ["the market does not sell the good and the stored rows cannot be read", "unpriced"],
    ["the live read fails", "failed"],
  ])("reads a market live at most twice a stop, restarts and all, where %s", async (_how, what) => {
    world.unpriced = what === "unpriced";
    world.markets[0].readAt = "2025-12-31T00:00:00.000Z"; // the row from before the stop
    await seed();
    await answering((url) => {
      if (what === "unpriced" && url === "/systems/X1-TEST/markets") return { status: 503, body: {} };
      if (what === "failed" && url.includes("forceRefresh=true")) return { status: 503, body: {} };
      return undefined;
    });

    await tick(15);
    await restart();
    await tick(15);

    expect(liveReads()).toBeLessThanOrEqual(2);
    expect(liveReads()).toBeGreaterThan(0);
    expect(purchases()).toBe(0);
  });

  it("confirms a guessed no on the spot: a jump and its rise do not put off a contract that pays", async () => {
    world.volume = 20;
    await seed();
    await tick();
    world.markets[0].price = 905;

    await tick(40);

    expect(world.contract.terms.deliver[0].unitsFulfilled).toBe(100);
    expect(await events("contract_put_off")).toEqual([]);
  });

  it("delivers the goods aboard of a contract whose buying keeps failing before it gives the contract up", async () => {
    world.volume = 20;
    await seed();
    await tick();
    // A failed stored read is nobody's fault: its budget is long, so the task starts one short of it.
    await pool.query("UPDATE ship_task SET unrelated_failure_count = 299");
    let down = true;
    await answering((url) => (down && url === `/waypoints/${MARKET}/market` ? { status: 400, body: {} } : undefined));

    await tick(12);
    down = false;

    expect(world.contract.terms.deliver[0].unitsFulfilled).toBe(20);
    expect(world.ship.cargo.units).toBe(0);
  });

  /** The price jumps after the first batch of every stop and is back once the goods are gone. */
  it("never buys a unit twice, however the price swings", async () => {
    world.volume = 10;
    world.markets[0].price = world.markets[0].stored = 880;
    await seed();

    for (let i = 0; i < 300; i++) {
      await tick();
      const aboard = world.ship.cargo.units > 0;
      world.markets[0].price = aboard ? 1_100 : 880;
      if (!aboard) Object.assign(world.markets[0], { stored: 880, readAt: clock.now().toISOString() });
      if (i % 20 === 19) await post("planner/replan");
    }

    expect(world.unitsBought).toBeLessThanOrEqual(100);
    expect(world.contract.terms.deliver[0].unitsFulfilled).toBe(world.unitsBought);
  });

  it("buys the first batch of a contract that exactly breaks even", async () => {
    await pool.query("UPDATE knob SET value = 0 WHERE name = 'fuel.creditsPerUnitDistancePrior'");
    world.markets[0].price = world.markets[0].stored = 910;
    await seed();

    await tick(3);

    expect(world.unitsBought).toBeGreaterThan(0);
  });

  it("buys nothing at an unknown price: after a lost answer with no read left, what is aboard goes first", async () => {
    world.volume = 20;
    await seed(100, { task: { stopReads: 2, stopReadAt: T0 } });
    world.faults.push({ action: "purchase", carried: true, late: true });
    await tick();
    clock.advance(200_000);
    world.reconcile();

    await tick(2);

    expect(world.unitsBought).toBe(20);
    expect((await task()).phase).toBe("CONTRACT_TRAVEL_TO_DESTINATION");
  });

  it("keeps the price paid before a purchase whose answer was lost", async () => {
    world.volume = 20;
    await seed(100, { task: { paidUnitPrice: 8, stopReads: 2, stopReadAt: T0 } });
    world.faults.push({ action: "purchase", carried: true, late: true });
    await tick();
    clock.advance(200_000);
    world.reconcile();

    await tick();

    expect(await task()).toEqual(expect.objectContaining({ prevUnitPrice: 8, paidUnitPrice: 10, stopReads: 2 }));
  });
  describe("the reserve floor while buying (meta#638)", () => {
    const FLOOR = 5000;
    beforeEach(async () => {
      await pool.query("UPDATE knob SET value = $1 WHERE name = 'credit.reserveFloor'", [FLOOR]);
      world.chargesPurchases = true;
      world.volume = 10;
      Object.assign(world.markets[0], { price: 100, stored: 100, rise: 10 });
    });
    /** The smallest balance the account showed after any of `times` ticks. */
    const lowest = async (times: number) => {
      let low = world.credits;
      for (let i = 0; i < times; i++) {
        await tick();
        low = Math.min(low, world.credits);
      }
      return low;
    };

    it.each([
      ["second batch, no rise seen yet", 7000, 6000],
      ["third batch", 8200, 6100],
    ])("reads the price again near the floor and stays above it: %s", async (_batch, credits, left) => {
      world.credits = credits;
      await seed(40);

      expect(await lowest(8)).toBe(left);
      expect(world.freshReads).toEqual([MARKET, MARKET]);
    });

    it("reads no second time while the money above the floor pays two batches", async () => {
      world.credits = 20_000;
      await seed(40);

      expect(await lowest(4)).toBe(20_000 - 4600);
      expect(world.freshReads).toEqual([MARKET]);
    });

    it("judges by the last rise once the stop has no read left", async () => {
      world.credits = FLOOR + 1150;
      Object.assign(world.markets[0], { price: 120, readAt: T0.toISOString() });
      await seed(40, { task: { stopReads: 2, stopReadAt: T0, stopSeenAt: T0, prevUnitPrice: 100, paidUnitPrice: 110 } });

      expect(await lowest(2)).toBe(FLOOR + 1150);
      expect(await events("contract_reserve_floor")).toHaveLength(1);
    });

    it("checks the floor where the market shows no trade volume", async () => {
      world.volume = undefined;
      world.credits = 5500;
      await seed(40);

      expect(await lowest(3)).toBe(5500);
      expect(purchases()).toBe(0);
      expect(await events("contract_reserve_floor")).toHaveLength(1);
    });

    it("stays above it for a half bought contract with nothing aboard", async () => {
      world.credits = 7000;
      await seed(40, { task: { unitsDelivered: 10 } });

      expect(await lowest(8)).toBe(6000);
    });

    /** A second ship with its own contract, docked at the same market. */
    const secondShip = async () => {
      world.addShip("MINING-2");
      const other = "cmcontract0000000000000002";
      world.offers.push({ ...structuredClone(world.contract), id: other });
      await record(40, { id: other });
      const claimed = await new ContractRepo(pool, clock).claim(other);
      if (claimed === null) throw new Error("not claimed");
      const tasks = new ShipTaskRepo(pool, clock);
      await tasks.save({ ...startContractTask(await tasks.getOrCreate("MINING-2"), claimed), phase: "CONTRACT_PURCHASE" });
    };

    it.each([8250, 9450, 10_800, 10_950])("keeps two ships at one market above it, from %i", async (credits) => {
      world.credits = credits;
      await secondShip();
      await seed(40);

      expect(await lowest(12)).toBeGreaterThanOrEqual(FLOOR);
      expect(purchases()).toBeGreaterThan(0);
    });

    it.each([429, 400])("reads again for the retry of a purchase refused with %i: another ship raised the price", async (status) => {
      world.credits = 7050;
      await secondShip();
      world.faults.push({ action: "purchase", nth: 1, ship: SHIP, status });
      await seed(40);

      expect(await lowest(12)).toBeGreaterThanOrEqual(FLOOR);
    });

    it.each([429, 400])("reads again for the retry of a purchase refused with %i: anyone raised the price", async (status) => {
      world.credits = 6050;
      world.faults.push({ action: "purchase", nth: 1, status });
      await seed(40);
      await tick();
      world.markets[0].price = 150;

      expect(await lowest(6)).toBe(6050);
      expect(world.freshReads).toEqual([MARKET, MARKET]);
    });

    /** The estimate the planner judges the floor on: what ten units cost, which 6,050 credits carry. */
    const estimateFits = () => pool.query("UPDATE contract SET expected_profit = total_payment - 1000");

    it("gives the contract back near the floor on a price it can no longer read", async () => {
      world.credits = 6050;
      world.faults.push({ action: "purchase", nth: 1, status: 429 }, { action: "purchase", nth: 2, status: 429 });
      await seed(10);
      await estimateFits();
      await tick(2);
      world.markets[0].price = 150;

      expect(await lowest(5)).toBe(6050);
      expect(purchases()).toBe(2);
      expect(world.freshReads).toEqual([MARKET, MARKET]);
      expect(await events("contract_reserve_floor")).toHaveLength(1);
      expect(isIdle(await task())).toBe(true);
      expect((await row()).status).toBe("accepted");

      // After the hour's hold a new stop reads again, and buys.
      world.markets[0].price = 100;
      clock.advance(3_600_000);
      await tick(5);
      expect(world.unitsBought).toBe(10);
    });

    it.each([429, 400])("costs two reads, two purchase calls and one event an hour while purchases are refused with %i", async (status) => {
      world.credits = 6050;
      world.refused.set("purchase", status);
      await seed(10);
      await estimateFits();

      // Three hours, a tick a minute.
      for (let minute = 0; minute < 180; minute++) {
        await tick();
        clock.advance(55_000);
      }

      expect(world.freshReads).toHaveLength(6);
      expect(purchases()).toBe(6);
      expect(await events("contract_reserve_floor")).toHaveLength(3);
      expect(await events("mining_task_failed")).toHaveLength(0);
      expect(world.credits).toBe(6050);
    });

    it("delivers what is aboard where it can no longer read the price near the floor", async () => {
      world.credits = 6050;
      world.ship.cargo = { ...world.ship.cargo, units: 10, inventory: [{ symbol: "IRON_ORE", units: 10 }] };
      await seed(40, { task: { stopReads: 2, stopReadAt: T0, stopSeenAt: T0, prevUnitPrice: 100, paidUnitPrice: 100 } });

      await tick();

      expect(purchases()).toBe(0);
      expect(await events("contract_purchase_skipped")).toEqual([expect.objectContaining({ reason: "price unknown" })]);
    });

    it("counts a purchase whose answer was lost at the price it was judged at", async () => {
      world.credits = 7400;
      Object.assign(world.markets[0], { price: 120, readAt: T0.toISOString() });
      await secondShip();
      await seed(40, { task: { stopReads: 1, stopReadAt: T0, stopSeenAt: T0, prevUnitPrice: 100, paidUnitPrice: 110 } });
      // The stored balance has not paid the lost purchase yet.
      const answer = world.answer;
      const before = world.credits;
      let unpaid = 0;
      world.answer = (req) => {
        const res = answer(req);
        if (req.url.endsWith(`/${SHIP}/purchase`) && unpaid === 0) unpaid = before - world.credits;
        return req.url.startsWith("/copy/agent") ? { status: 200, body: { credits: world.credits + unpaid } } : res;
      };
      world.faults.push({ action: "purchase", nth: 1, ship: SHIP, carried: true, late: true });

      expect(await lowest(3)).toBeGreaterThanOrEqual(FLOOR);
      expect(unpaid).toBe(1200);
    });
  });

  describe("a price older than a few minutes", () => {
    const LATER_MS = 6 * 60_000;
    /** One batch of 20 bought at 10, then a pause in which the market moved to `price`. */
    const pausedAfterOneBatch = async (price: number) => {
      world.volume = 20;
      await seed(100);
      await startApp();
      await tick();
      clock.advance(LATER_MS);
      world.markets[0].price = price;
    };

    it("is read again before the next batch", async () => {
      await pausedAfterOneBatch(2_000);

      await tick(3);

      expect(world.unitsBought).toBe(20);
      expect(world.freshReads).toHaveLength(2);
    });

    it("is not bought on once the stop has no read left: what is aboard is delivered", async () => {
      await pausedAfterOneBatch(10);
      await pool.query("UPDATE ship_task SET stop_reads = 2");
      world.markets[0].price = 2_000;

      await tick(2);

      expect(world.unitsBought).toBe(20);
      expect(world.freshReads).toHaveLength(1);
      expect((await new ShipTaskRepo(pool, clock).getOrCreate(SHIP)).phase).toMatch(/DESTINATION|DELIVER/);
    });

    it("is not bought on with nothing aboard either: the stop waits for a stored row", async () => {
      await seed(100, { task: { stopReads: 2, stopReadAt: T0 } });
      clock.advance(LATER_MS);
      world.markets[0].price = 2_000;
      await startApp();

      await tick(3);
      expect(world.unitsBought).toBe(0);

      world.markets[0].stored = 10;
      world.markets[0].price = 10;
      world.markets[0].readAt = clock.now().toISOString();
      await tick(3);
      expect(world.unitsBought).toBeGreaterThan(0);
      expect(world.freshReads).toHaveLength(0);
    });
  });

  describe("a price is as old as the moment it was seen, not the read that was tried", () => {
    const HOUR_MS = 3_600_000;
    const failures: [string, { status: number; body: unknown }][] = [
      ["is refused", { status: 400, body: { error: { message: "no" } } }],
      ["answers 503", { status: 503, body: {} }],
      ["gets no whole answer", { status: 200, body: "{" }],
      ["answers without data", { status: 200, body: { data: null } }],
    ];
    const failLiveReads = (answer: { status: number; body: unknown }) =>
      answering((url) => (url.includes("forceRefresh=true") ? answer : undefined));
    const phase = async () => (await task()).phase;

    it.each(failures)("delivers what is aboard after a pause of an hour, where the second read %s", async (_how, answer) => {
      world.volume = 20;
      await seed(100);
      await startApp();
      await tick();
      clock.advance(HOUR_MS);
      world.markets[0].price = 2_000;
      await failLiveReads(answer);

      await tick(3);

      expect(world.unitsBought).toBe(20);
      expect(await phase()).toMatch(/DESTINATION|DELIVER/);
    });

    it.each(failures)("buys nothing with nothing aboard, where the second read %s", async (_how, answer) => {
      await seed(100, { task: { stopReads: 1, stopReadAt: T0 } });
      clock.advance(HOUR_MS);
      world.markets[0].price = 2_000;
      await startApp();
      await failLiveReads(answer);

      await tick(3);

      expect(world.unitsBought).toBe(0);
    });

    it("does not count a read that was counted and never answered, as after a restart in between", async () => {
      world.volume = 20;
      await seed(100);
      await startApp();
      await tick();
      clock.advance(HOUR_MS);
      world.markets[0].price = 2_000;
      // What a process killed after the count leaves.
      await pool.query("UPDATE ship_task SET stop_reads = 2, stop_read_at = $1", [clock.now()]);
      await restart();

      await tick(3);

      expect(world.unitsBought).toBe(20);
      expect(await phase()).toMatch(/DESTINATION|DELIVER/);
    });

    it("takes the row a late read stored, whose answer was lost, for a price seen", async () => {
      await seed(100, { task: { stopReads: 2, stopReadAt: T0 } });
      clock.advance(HOUR_MS);
      await pool.query("UPDATE ship_task SET stop_read_at = $1", [clock.now()]);
      world.markets[0].readAt = clock.now().toISOString();
      await startApp();

      await tick();

      expect(world.unitsBought).toBeGreaterThan(0);
      expect(world.freshReads).toHaveLength(0);
    });

    it("counts a purchase answered at the stop as a price seen, where the stored row stays behind", async () => {
      world.volume = 10;
      await seed(100);
      await startApp();
      await tick();
      // The row did not keep either read, and none is left: only the purchases say what the price is.
      world.markets[0].readAt = "2025-12-31T00:00:00.000Z";
      await pool.query("UPDATE ship_task SET stop_reads = 2");
      for (let i = 0; i < 3; i++) {
        clock.advance(4 * 60_000);
        await tick();
      }

      expect(world.unitsBought).toBe(40);
    });
  });

  describe("the contracts list and the take-up of what is aboard", () => {
    const FLEET_MATE = "OTHER-1";
    const aboard = (ship: string, units: number) => {
      const cargo = world.ships.get(ship)?.cargo;
      if (cargo === undefined) throw new Error(`no ship ${ship}`);
      Object.assign(cargo, { units, inventory: units > 0 ? [{ symbol: "IRON_ORE", units }] : [] });
    };

    it.each(["/systems/X1-TEST/markets", "/systems/X1-TEST/waypoints"])(
      "answers with the row's own figures while %s cannot be read",
      async (broken) => {
        await record(100);
        await pool.query("UPDATE contract SET goods_spent = 60000, status = 'accepted'");
        await startApp();
        await answering((url) => (url === broken ? { status: 503, body: {} } : undefined));

        const shown = await card();

        expect(shown?.expectedProfit).toBe(80_000);
      }
    );

    it("shows the loss of the rest where the units the row counts as aboard are on a ship taken by hand", async () => {
      await record(40);
      await pool.query("UPDATE contract SET goods_spent = 100, status = 'accepted', rest_units = 0, expected_profit = 89900");
      world.addShip(FLEET_MATE);
      aboard(SHIP, 40);
      world.markets[0].price = world.markets[0].stored = 2_600;
      await startApp();
      await post(`autopilot/ships/${SHIP}/manual`);

      const shown = await card();

      // 40 units at 2,600 against the 90,000 still to come.
      expect(shown?.expectedProfit).toBeLessThanOrEqual(-14_000);
      expect(shown?.expectedCost).toBeGreaterThanOrEqual(104_000);
    });

    it.each([
      ["past", 20, false],
      ["far enough off", 100_000, true],
    ])("with everything owed aboard and the deadline %s, goes to deliver: %s", async (_how, seconds, goes) => {
      await record(40);
      await pool.query("UPDATE contract SET goods_spent = 4000, status = 'accepted'");
      world.contract.terms.deliver[0].unitsRequired = 40;
      world.contract.terms.deadline = new Date(T0.getTime() + seconds * 1000).toISOString();
      aboard(SHIP, 40);
      // An engine, so that a flight takes time.
      Object.assign(world.ship, { engine: { speed: 30 } });
      await startApp();

      await tick(3);

      expect((await row()).status).toBe(goes ? "assigned" : "accepted");
    });

    it("reads the stored markets of a system once a tick while they cannot be read, with one error line", async () => {
      await record(100);
      world.addShip(FLEET_MATE);
      await startApp();
      await answering((url) => (url === "/systems/X1-TEST/markets" ? { status: 503, body: {} } : undefined));
      await pool.query("DELETE FROM event_log");
      const before = stub.calls.filter((c) => c.url === "/systems/X1-TEST/markets").length;

      await tick();

      expect(await events("mining_tick_error")).toHaveLength(1);
      expect(stub.calls.filter((c) => c.url === "/systems/X1-TEST/markets").length - before).toBe(1);
    });

    it("holds back the fuel a BURN ship burns on the contract it works", async () => {
      await seed(100);
      await new ContractRepo(pool, clock).record({
        contractId: "C-2",
        tradeSymbol: "IRON_ORE",
        destinationWaypoint: DEST,
        unitsRequired: 100,
        totalPayment: 91_000,
        onFulfilled: 90_000,
        status: "accepted",
        expectedProfit: 80_000,
        cycleHours: 1,
        travelDistance: 20,
        procurementMarket: MARKET,
        operatorAccepted: false,
      });
      world.ship.nav.flightMode = "BURN";
      // Both contracts cost 11,000 at CRUISE; the floor leaves 50 credits to spare.
      await pool.query("UPDATE knob SET value = $1 WHERE name = 'credit.reserveFloor'", [world.credits - 22_050]);
      await startApp();

      const res = await request(app).get(`${BASE}/autopilot/contracts`).expect(200);
      const other = (res.body as { contracts: { contractId: string; waiting: string | null }[] }).contracts.find((c) => c.contractId === "C-2");

      expect(other?.waiting).toBe("reserve-floor");
    });
  });

  describe("the figures of a half bought contract wherever they are read or written", () => {
    /** 40 of 100 units left, with figures from when 90 were left. */
    const stale = async () => {
      await record(100);
      await pool.query(
        "UPDATE contract SET goods_spent = 60000, status = 'accepted', rest_units = 90, expected_profit = 1000"
      );
      world.contract.terms.deliver[0].unitsFulfilled = 0;
      world.markets[0].price = world.markets[0].stored = 100;
    };

    it("are written with the claim, so what is held back for it is the rest's cost", async () => {
      await stale();
      await startApp();

      await post("planner/replan");
      await tick();

      const kept = await figures();
      expect(kept.rest_units).toBe(100);
      expect(Number(kept.expected_profit)).toBeGreaterThan(79_000);
    });

    it("are written with a press too", async () => {
      await stale();
      await startApp();
      await post("autopilot/arm", { mode: "shadow" });
      const res = await request(app).get(`${BASE}/planner/evaluation`).query({ ships: SHIP }).expect(200);
      const [evaluation] = (res.body as { evaluations: { stamp: string }[] }).evaluations;

      const pressed = await post(`autopilot/ships/${SHIP}/cycle`, { kind: "contract", target: CONTRACT, proposal: false, stamp: evaluation.stamp });

      expect(pressed.status).toBe(200);
      expect((await figures()).rest_units).toBe(100);
    });

    it("replace older ones at a market change", async () => {
      world.markets[0].price = 5000;
      addMarket(1_500);
      await seedDelivered(60, 40_000);
      await pool.query("UPDATE contract SET rest_units = 90");

      await tick();

      expect((await figures()).rest_units).toBe(40);
    });

    it("are judged anew for the contracts list, which shows no wait where a market pays again", async () => {
      await stale();
      await pool.query("UPDATE contract SET put_off_at = $1", [T0]);
      await startApp();

      const shown = await card();

      expect(shown?.waiting).toBeNull();
      expect(shown?.expectedProfit).toBeGreaterThan(79_000);
    });
  });

});
