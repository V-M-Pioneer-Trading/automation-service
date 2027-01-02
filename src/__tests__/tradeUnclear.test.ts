/**
 * @file meta#606: after an unclear answer to a purchase or a sale a ship sends nothing more until it is known whether it
 * happened. Real scheduler ticks over real Postgres against a game whose stored copy can lag (`testSupport/world.ts`).
 */

import type { Express } from "express";
import { readdirSync, readFileSync } from "fs";
import type { Pool } from "pg";
import request from "supertest";
import { startConfirmedCycle, type ConfirmedCycles } from "../confirmedCycles";
import { ContractRepo } from "../contractRepo";
import { startContractTask } from "../contractTask";
import { createPool, migrate } from "../db";
import { createGameClients } from "../gameClients";
import { startMiningTask } from "../miningTask";
import { autopilotRestored, stopSchedulers } from "../server";
import { isIdle, ShipTaskRepo, type ShipTask } from "../shipTaskRepo";
import { forceAnomalyTick, forceFleetTick, stopBackgroundSchedulers } from "../testSupport/appHooks";
import { bearer } from "../testSupport/authTokens";
import { createTestApp } from "../testSupport/createTestApp";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Stub } from "../testSupport/stubServers";
import { unclearShipOrder } from "../testSupport/unclearShipOrder";
import { BELT, CONTRACT, DEST, MARKET, SHIP, T0, World, type Fault } from "../testSupport/world";
import { isSurelyRefused } from "../tradeNote";
import { withTransaction } from "../transaction";

const BASE = "/api/automation/v1/autopilot";
const OTHER = "OTHER-2";
const THIRD = "THIRD-3";
const SECOND_CONTRACT = "cmcontract0000000000000002";

describe("an unclear purchase or sale (meta#606)", () => {
  let pool: Pool;
  let clock: FakeClock;
  let world: World;
  let stub: Stub;
  let apps: Express[];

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

  const newApp = async (): Promise<Express> => {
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
    return app;
  };
  const arm = (app: Express, mode: "live" | "shadow" = "live") =>
    request(app).post(`${BASE}/arm`).set("Authorization", bearer()).send({ mode });
  const startApp = async (mode: "live" | "shadow" = "live"): Promise<Express> => {
    const app = await newApp();
    await arm(app, mode);
    return app;
  };
  /** The old process stops without an abort; the new one restores from the same database, in Shadow, and is armed again. */
  const restart = async (app: Express, mode: "live" | "shadow" = "live"): Promise<Express> => {
    await stopSchedulers(app);
    apps = apps.filter((a) => a !== app);
    const next = await newApp();
    await arm(next, mode);
    return next;
  };

  const tick = async (app: Express, times = 1) => {
    for (let i = 0; i < times; i++) {
      await forceFleetTick(app);
      clock.advance(5000);
    }
  };
  /** The next reconcile, more than the settle time after the last send. */
  const reconcile = () => {
    clock.advance(200_000);
    world.reconcile();
  };
  const sent = (action: string) => stub.calls.filter((c) => c.method === "POST" && c.url.endsWith(`/${action}`));
  const tasks = () => new ShipTaskRepo(pool, clock);
  const row = async (ship = SHIP): Promise<ShipTask> => {
    const task = await tasks().get(ship);
    if (task === null) throw new Error("no row");
    return task;
  };
  const events = async (type: string) =>
    (await pool.query("SELECT detail FROM event_log WHERE type = $1 ORDER BY id", [type])).rows.map((r) => (r as { detail: Record<string, unknown> }).detail);
  const notes = async () =>
    (await pool.query<{ ship_symbol: string; trade_note: Record<string, unknown> }>("SELECT ship_symbol, trade_note FROM ship_task WHERE trade_note IS NOT NULL ORDER BY ship_symbol"))
      .rows;
  const contractStatus = async (id = CONTRACT) => (await pool.query<{ status: string }>("SELECT status FROM contract WHERE contract_id = $1", [id])).rows[0]?.status;
  const take = (app: Express, ship = SHIP) => request(app).post(`${BASE}/ships/${ship}/manual`).set("Authorization", bearer());
  const back = (app: Express, ship = SHIP) => request(app).post(`${BASE}/ships/${ship}/autopilot`).set("Authorization", bearer());

  /** Ticks, with a reconcile every 200 s of game time, until `done`. */
  const drive = async (app: Express, done: () => boolean | Promise<boolean>, check?: () => void) => {
    for (let i = 0; i < 600; i++) {
      if (await done()) return;
      await tick(app);
      check?.();
      if (i % 40 === 39) world.reconcile();
    }
    throw new Error("never done");
  };

  const record = async (contractId: string, units: number, tradeSymbol = "IRON_ORE") => {
    const contracts = new ContractRepo(pool, clock);
    await contracts.record({
      contractId,
      tradeSymbol,
      destinationWaypoint: DEST,
      unitsRequired: units,
      totalPayment: 91_000,
      status: "accepted",
      expectedProfit: 80_000,
      cycleHours: 1,
      travelDistance: 40,
      procurementMarket: MARKET,
      operatorAccepted: false,
    });
  };
  /** A contract ship docked at the procurement market, about to buy. */
  const seedContract = async (units: number, fields: Partial<ShipTask> = {}, ship = SHIP, contractId = CONTRACT, tradeSymbol = "IRON_ORE") => {
    if (contractId === CONTRACT) world.contract.terms.deliver[0].unitsRequired = units;
    await record(contractId, units, tradeSymbol);
    const claimed = await new ContractRepo(pool, clock).claim(contractId);
    if (claimed === null) throw new Error("not claimed");
    await tasks().save({ ...startContractTask(await tasks().getOrCreate(ship), claimed), phase: "CONTRACT_PURCHASE", ...fields });
  };
  const hold = (capacity: number, units = 0, good = "IRON_ORE", ship = SHIP) => {
    const s = world.ships.get(ship);
    if (s === undefined) throw new Error("no ship");
    s.cargo.capacity = capacity;
    s.cargo.units = units;
    s.cargo.inventory = units > 0 ? [{ symbol: good, units }] : [];
  };
  /** A mining ship docked at the sell market with `units` aboard. */
  const seedSale = async (units: number, ship = SHIP) => {
    world.contract.fulfilled = true;
    hold(units, units, "IRON_ORE", ship);
    await tasks().save({ ...startMiningTask(await tasks().getOrCreate(ship), BELT), phase: "SELL", marketWaypoint: MARKET });
  };

  const WHERE = {
    single: { units: 40, volume: undefined, nth: 1 },
    first: { units: 60, volume: 20, nth: 1 },
    middle: { units: 60, volume: 20, nth: 2 },
    last: { units: 60, volume: 20, nth: 3 },
  } as const;
  const ANSWERS = {
    "carried out, copy prompt": { carried: true, late: false },
    "carried out, copy late": { carried: true, late: true },
    "not carried out": { carried: false, late: false },
  } as const;
  const matrix = Object.keys(WHERE).flatMap((where) =>
    Object.keys(ANSWERS).flatMap((answer) =>
      ["same", "higher"].flatMap((volume) =>
        ["no restart", "restart"].map((restarted) => [where, answer, volume, restarted] as [keyof typeof WHERE, keyof typeof ANSWERS, string, string])
      )
    )
  );

  /** Lose the answer of one send, then run until `done`; a higher volume and a restart happen right after the loss. */
  const run = async (
    action: "purchase" | "sell",
    where: keyof typeof WHERE,
    answer: keyof typeof ANSWERS,
    volume: string,
    restarted: string,
    done: () => Promise<boolean>,
    check: () => void
  ) => {
    const { nth } = WHERE[where];
    world.volume = WHERE[where].volume;
    world.faults.push({ action, nth, ...ANSWERS[answer] });
    let app = await startApp();
    for (let i = 0; i < 100 && sent(action).length < nth; i++) {
      await tick(app);
      check();
    }
    expect(sent(action)).toHaveLength(nth);
    if (volume === "higher") world.volume = 1000;
    if (restarted === "restart") app = await restart(app);
    // Nothing more is sent before the copy can show what happened.
    if (answer !== "carried out, copy prompt") {
      await tick(app, 20);
      expect(sent(action)).toHaveLength(nth);
    }
    await drive(app, done, check);
  };

  describe("a purchase", () => {
    it.each(matrix)("%s batch, %s, volume %s, %s: exactly what is owed", async (where, answer, volume, restarted) => {
      const { units } = WHERE[where];
      hold(units);
      await seedContract(units);

      await run("purchase", where, answer, volume, restarted, async () => (await contractStatus()) === "fulfilled", () => {
        expect(world.unitsBought).toBeLessThanOrEqual(units);
      });

      expect(world.unitsBought).toBe(units);
      expect(await notes()).toEqual([]);
    });

    it("of a load in one purchase, hold 80 and contract 40, late copy: 40 are bought (the ticket's case 1)", async () => {
      hold(80);
      await seedContract(40);
      world.faults.push({ action: "purchase", carried: true, late: true });
      const app = await startApp();

      await drive(app, async () => (await contractStatus()) === "fulfilled");

      expect(world.unitsBought).toBe(40);
    });

    it("answered 429, is sent again on the next tick without a reconcile", async () => {
      hold(40);
      await seedContract(40);
      world.faults.push({ action: "purchase", status: 429 });
      const app = await startApp();

      await tick(app, 2);

      expect(sent("purchase")).toHaveLength(2);
      expect(world.unitsBought).toBe(40);
    });

    it.each([
      ["503", { status: 503 }],
      ["504", { status: 504 }],
      ["408", { status: 408 }],
      ["an unreadable 200", { status: 200, body: "not json" }],
    ] as [string, Partial<Fault>][])("answered %s waits until a reconcile settled, also over a restart", async (_name, fault) => {
      hold(40);
      await seedContract(40);
      world.faults.push({ action: "purchase", ...fault });
      let app = await startApp();
      await tick(app, 10);
      expect(sent("purchase")).toHaveLength(1);
      world.reconcile(); // too early: not yet settled after the send
      await tick(app, 3);
      expect(sent("purchase")).toHaveLength(1);

      app = await restart(app);
      reconcile();
      await tick(app, 2);

      expect(sent("purchase")).toHaveLength(2);
      expect(world.unitsBought).toBe(40);
    });

    it("answered with success but no copy update: the next batch waits for the copy", async () => {
      hold(60);
      await seedContract(60);
      world.volume = 20;
      world.dropped.add("purchase");
      const app = await startApp();

      await tick(app, 10);
      expect(sent("purchase")).toHaveLength(1);

      world.dropped.clear();
      reconcile();
      await tick(app, 3);
      expect(world.unitsBought).toBe(60);
      expect((await events("trade_unclear_settled"))).toEqual([]);
    });

    it("is not judged on an old hold when a reconcile finishes between the gate's two reads", async () => {
      hold(40);
      await seedContract(40);
      world.faults.push({ action: "purchase", carried: true, late: true });
      const app = await startApp();
      await tick(app);
      clock.advance(200_000);
      world.afterRead = (url) => {
        if (url !== `/copy/ships/${SHIP}`) return;
        world.afterRead = undefined;
        world.reconcile();
      };

      await tick(app, 5);

      expect(world.unitsBought).toBe(40);
      expect(sent("purchase")).toHaveLength(1);
      // Judged on the old hold it would read "nothing bought", which the next tick's snapshot hides from the counts.
      expect(await events("trade_unclear_settled")).toEqual([expect.objectContaining({ happened: true, units: 40 })]);
    });

    it("is noted before the call, so a crash during the call leaves the note", async () => {
      hold(40);
      await seedContract(40);
      const release = world.hold("purchase");
      const app = await startApp();
      const running = forceFleetTick(app);
      while (sent("purchase").length === 0) await new Promise((r) => setImmediate(r));

      const during = await notes();

      release();
      await running;
      expect(during.map((n) => n.ship_symbol)).toEqual([SHIP]);
    });

    it("books the units the copy shows at the price seen, once", async () => {
      hold(60);
      await seedContract(60);
      world.volume = 20;
      world.faults.push({ action: "purchase", carried: true, late: true });
      const app = await startApp();
      await tick(app);
      reconcile();
      await tick(app);

      expect((await row()).paidUnitPrice).toBe(10);
      expect(await events("trade_unclear_settled")).toEqual([
        { shipSymbol: SHIP, action: "buy", tradeSymbol: "IRON_ORE", units: 20, happened: true, unitPrice: 10, contractId: CONTRACT },
      ]);
    });

    it("that a hand purchase covered meanwhile is not bought again", async () => {
      hold(40);
      await seedContract(40);
      world.faults.push({ action: "purchase" });
      const app = await startApp();
      await tick(app);
      await take(app);
      world.load(world.ship, 40); // by hand
      await back(app);
      reconcile();

      await tick(app, 20);

      expect(sent("purchase")).toHaveLength(1);
    });
  });

  describe("a sale", () => {
    it.each(matrix)("%s batch, %s, volume %s, %s: everything sold once, revenue booked once", async (where, answer, volume, restarted) => {
      const { units } = WHERE[where];
      await seedSale(units);
      const complete = async () => (await events("mining_cycle_complete")).length > 0;

      await run("sell", where, answer, volume, restarted, complete, () => {
        expect(world.unitsSold).toBeLessThanOrEqual(units);
      });

      expect(world.unitsSold).toBe(units);
      expect((await events("mining_cycle_complete"))[0].revenue).toBe(units * 50);
      // Every send the game carried out was one batch: nothing went twice.
      expect(await notes()).toEqual([]);
    });

    it("of other goods before a contract purchase is not sent twice", async () => {
      hold(80, 40);
      await seedContract(40, { phase: "CONTRACT_SELL", marketWaypoint: MARKET }, SHIP, CONTRACT, "COPPER");
      world.faults.push({ action: "sell", carried: true, late: true });
      const app = await startApp();

      await tick(app, 20);
      expect(sent("sell")).toHaveLength(1);
      reconcile();
      await tick(app, 3);

      expect(sent("sell")).toHaveLength(1);
      expect(world.unitsSold).toBe(40);
      expect((await events("trade_unclear_settled"))[0]).toMatchObject({ action: "sell", happened: true, units: 40 });
    });

    it("a 5xx storm on every ship: each waits, then each sells once", async () => {
      world.addShip(OTHER);
      world.addShip(THIRD);
      for (const ship of [SHIP, OTHER, THIRD]) await seedSale(40, ship);
      for (const ship of [SHIP, OTHER, THIRD]) world.faults.push({ action: "sell", ship, status: 502 });
      const app = await startApp();

      await tick(app, 20);
      expect(sent("sell")).toHaveLength(3);
      reconcile();
      await tick(app, 6);

      expect(sent("sell")).toHaveLength(6);
      expect(world.unitsSold).toBe(120);
    });
  });

  describe("the limit of the wait", () => {
    it("alerts once at 30 minutes, hands the ship to the operator, keeps the note and sends nothing", async () => {
      hold(40);
      await seedContract(40);
      world.faults.push({ action: "purchase" });
      const app = await startApp();
      await tick(app);
      clock.advance(29 * 60_000);
      await tick(app);
      expect(await events("trade_unclear_limit")).toEqual([]);
      expect((await row()).manual).toBe(false);

      clock.advance(60_000);
      await tick(app);

      expect((await row()).manual).toBe(true);
      expect(await events("trade_unclear_limit")).toEqual([
        { shipSymbol: SHIP, tradeSymbol: "IRON_ORE", action: "buy", units: 40, unitPrice: 10, contractId: CONTRACT },
      ]);
      expect((await events("ship_manual_control_taken"))[0]).toMatchObject({ shipSymbol: SHIP, reason: "trade_unclear" });
      expect((await notes()).map((n) => n.ship_symbol)).toEqual([SHIP]);
      await forceAnomalyTick(app);
      const digest = await request(app).get("/api/automation/v1/anomalies/digest");
      expect(JSON.stringify(digest.body)).toContain("trade_unclear");
      for (let i = 0; i < 50; i++) {
        clock.advance(31 * 60_000);
        await tick(app);
      }
      expect(await events("trade_unclear_limit")).toHaveLength(1);
      expect(sent("purchase")).toHaveLength(1);

      // Handed back with the note still open: still nothing, until the copy shows it.
      await back(app);
      await tick(app, 2);
      expect(sent("purchase")).toHaveLength(1);
    });

    it("starts again at the hand-back, with one alert per window", async () => {
      hold(40);
      await seedContract(40);
      world.faults.push({ action: "purchase" });
      const app = await startApp();
      await tick(app);
      clock.advance(30 * 60_000);
      await tick(app);
      clock.advance(40 * 60_000);
      await back(app);

      await tick(app, 2);
      clock.advance(29 * 60_000);
      await tick(app);
      expect(await events("trade_unclear_limit")).toHaveLength(1);
      expect((await row()).manual).toBe(false);

      clock.advance(60_000);
      await tick(app, 3);

      expect(await events("trade_unclear_limit")).toHaveLength(2);
      expect((await row()).manual).toBe(true);
      expect(sent("purchase")).toHaveLength(1);
    });

    it("counts from the arm, not from the send, after a restart", async () => {
      hold(40);
      await seedContract(40);
      world.faults.push({ action: "purchase" });
      let app = await startApp();
      await tick(app);
      clock.advance(3_600_000);
      app = await restart(app);

      await tick(app, 2);

      expect(await events("trade_unclear_limit")).toEqual([]);
    });

    it("does not run in shadow", async () => {
      hold(40);
      await seedContract(40);
      world.faults.push({ action: "purchase" });
      let app = await startApp();
      await tick(app);
      app = await restart(app, "shadow");
      clock.advance(3_600_000);

      await tick(app, 3);

      expect(await events("trade_unclear_limit")).toEqual([]);
      expect((await row()).manual).toBe(false);
    });
  });

  describe("while a note is open", () => {
    it("the contract of a taken ship is not claimed by another until it is settled", async () => {
      hold(40);
      world.addShip(OTHER);
      await seedContract(40);
      world.faults.push({ action: "purchase", ship: SHIP, carried: true, late: true });
      const app = await startApp();
      await tick(app);
      await take(app);
      expect(await contractStatus()).toBe("accepted");

      await tick(app, 20);
      expect(await contractStatus()).toBe("accepted");
      expect(isIdle(await row(OTHER))).toBe(true);
      expect(sent("purchase")).toHaveLength(1);

      reconcile();
      await tick(app, 2);
      expect(await notes()).toEqual([]);
    });

    it("its money counts against the floor for the other ships, not twice for its own assigned contract", async () => {
      hold(40);
      await seedContract(40);
      world.faults.push({ action: "purchase", ship: SHIP });
      const app = await startApp();
      await tick(app);
      const contracts = new ContractRepo(pool, clock);
      const fleet = [...world.ships.values()];
      const assigned = await contracts.committedSpend(fleet);
      await pool.query("UPDATE contract SET status = 'accepted'");

      // Assigned: the contract's own reserve. Released: the note's 40 units at 10.
      expect(await contracts.committedSpend(fleet)).toBe(400);
      expect(assigned).toBe(11_000);
      expect(await contracts.committedSpend([])).toBe(400);
    });

    it("a second ship does not buy below the floor the open money leaves", async () => {
      hold(40);
      world.addShip(OTHER);
      hold(40, 0, "IRON_ORE", OTHER);
      world.addOffer(SECOND_CONTRACT);
      world.offers[0].accepted = true;
      world.offers[0].terms.deliver[0].unitsRequired = 40;
      world.credits = 1000;
      await pool.query("UPDATE knob SET value = 500 WHERE name = 'credit.reserveFloor'");
      await seedContract(40);
      world.faults.push({ action: "purchase", ship: SHIP });
      world.volume = 40; // the floor is judged only where the market shows a volume
      const app = await startApp();
      await tick(app);
      await seedContract(40, {}, OTHER, SECOND_CONTRACT);

      await tick(app, 3);

      // 1000 - 400 open - 400 for its own load is under 500.
      expect(sent("purchase")).toHaveLength(1);
    });

    it.each([
      ["no ship order", 0, 1],
      ["a ship purchase still unanswered (meta#518)", 500, 0],
    ])("a contract buys its load only with money that is still there: %s", async (_name, shownPrice, purchases) => {
      hold(40);
      world.credits = 1000;
      world.chargesPurchases = true;
      world.volume = 40;
      await pool.query("UPDATE knob SET value = 500 WHERE name = 'credit.reserveFloor'");
      await seedContract(40);
      if (shownPrice > 0) await unclearShipOrder(pool, shownPrice);
      const app = await startApp();

      await tick(app);

      expect(sent("purchase")).toHaveLength(purchases);
    });

    it.each([1300, 1350])("the money of an answered purchase counts once: with %i and a floor of 500 both ships buy", async (balance) => {
      hold(40);
      world.addShip(OTHER);
      hold(40, 0, "IRON_ORE", OTHER);
      world.addOffer(SECOND_CONTRACT);
      world.offers[0].accepted = true;
      world.offers[0].terms.deliver[0].unitsRequired = 40;
      world.credits = balance;
      world.chargesPurchases = true;
      await pool.query("UPDATE knob SET value = 500 WHERE name = 'credit.reserveFloor'");
      await seedContract(40);
      await seedContract(40, {}, OTHER, SECOND_CONTRACT);
      world.volume = 40;
      const app = await startApp();

      await tick(app);

      expect(sent("purchase")).toHaveLength(2);
      expect(world.credits).toBe(balance - 800);
    });

    it("a confirmed cycle continued by a new press buys the rest once", async () => {
      hold(60);
      world.volume = 20;
      world.faults.push({ action: "purchase", nth: 2, carried: true, late: true });
      let app = await startApp("shadow");
      await seedContract(60);
      const confirm = async (a: Express) => {
        const cycle = await withTransaction(pool, (client) => startConfirmedCycle(client, clock, SHIP, { actor: "user_op", continued: false }));
        (a.locals.confirmedCycles as ConfirmedCycles).start(SHIP, cycle);
      };
      await confirm(app);
      await tick(app, 10);
      expect(sent("purchase")).toHaveLength(2);
      app = await restart(app, "shadow");
      reconcile();
      await tick(app, 2);
      expect(await notes()).toEqual([]);
      await confirm(app);

      await drive(app, async () => isIdle(await row()));

      expect(world.unitsBought).toBe(60);
    });

    it("a ship gone from the copy loses its note only once a reconcile settled", async () => {
      hold(40);
      world.addShip(OTHER);
      await seedContract(40);
      world.faults.push({ action: "purchase", ship: SHIP });
      const app = await startApp();
      await tick(app);
      world.ships.delete(SHIP);
      await tick(app, 3);
      expect((await notes()).map((n) => n.ship_symbol)).toEqual([SHIP]);
      // Still noted, so the other ship does not take the contract and buy what may already be bought.
      expect(sent("purchase")).toHaveLength(1);

      reconcile();
      await tick(app, 2);

      expect(await notes()).toEqual([]);
    });
  });

  describe("what is surely refused", () => {
    it("is what was never sent or what the game did not carry out", async () => {
      const clients = (url: string, token = () => Promise.resolve("t")) =>
        createGameClients({ agentServiceUrl: url, fleetServiceUrl: url, navigationServiceUrl: url, marketServiceUrl: url, authTokenSource: { getToken: token } }).forWork({
          work: "contract",
          route: "r",
          cycle: "c",
        } as never);
      const failure = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e);

      // Nothing listens: the connection is refused, so nothing was sent.
      const closed = await startStub(() => ({ status: 200, body: {} }));
      await closed.close();
      expect(isSurelyRefused(await failure(clients(closed.url).sell(SHIP, "IRON_ORE", 1)))).toBe(true);
      expect(isSurelyRefused(await failure(clients(stub.url, () => Promise.reject(new Error("down"))).sell(SHIP, "IRON_ORE", 1)))).toBe(true);
      for (const [status, refused] of [[429, true], [400, true], [409, true], [401, true], [403, true], [404, true], [408, false], [425, false], [500, false], [502, false], [503, false], [504, false]] as const) {
        world.faults.push({ action: "sell", status });
        expect([status, isSurelyRefused(await failure(clients(stub.url).sell(SHIP, "IRON_ORE", 1)))]).toEqual([status, refused]);
      }
      expect(isSurelyRefused(new TypeError("our own"))).toBe(false);
    });
  });

  it("sends every purchase and sale from one place", () => {
    const dir = `${__dirname}/..`;
    const sources = readdirSync(dir).filter((f) => f.endsWith(".ts"));
    const using = (pattern: RegExp) => sources.filter((f) => pattern.test(readFileSync(`${dir}/${f}`, "utf8"))).sort();

    // Only the routines' words call them, on the clients the scheduler hands over, which write the note first.
    expect(using(/\.(purchase|sell)\(/)).toEqual(["constructionActions.ts", "contractActions.ts", "miningActions.ts", "tradeActions.ts", "tradeGate.ts"]);
    // meta#589: a supply is noted the same way.
    expect(using(/\.supplyConstruction\(/)).toEqual(["constructionActions.ts", "tradeGate.ts"]);
    expect(using(/advance(Construction|Contract|Mining|Scout|Trade)Task\(/)).toEqual(["constructionTask.ts", "scheduler.ts"]);
  });
});
