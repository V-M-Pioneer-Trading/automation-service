/**
 * @file meta#589: ships buy a construction material, fly to the site and supply it. Real scheduler ticks over real
 * Postgres against the stub game (`testSupport/world.ts`). Nothing starts the work yet, so a test writes the task.
 */

import type { Express } from "express";
import type { Pool } from "pg";
import request from "supertest";
import { ConstructionRepo, recordSite, resetConstruction } from "../construction";
import { startConstructionTask } from "../constructionTask";
import { constructionGuard } from "../constructionWork";
import type { GameClients, ShipSnapshot } from "../gameClients";
import { ContractRepo, type ContractRecord } from "../contractRepo";
import { startContractTask } from "../contractTask";
import { createPool, migrate } from "../db";
import { autopilotRestored, stopSchedulers } from "../server";
import { idleTask, ShipTaskRepo, type ShipTask } from "../shipTaskRepo";
import { forceFleetTick, stopBackgroundSchedulers } from "../testSupport/appHooks";
import { bearer } from "../testSupport/authTokens";
import { withTransaction } from "../transaction";
import { createTestApp } from "../testSupport/createTestApp";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Stub } from "../testSupport/stubServers";
import { unclearShipOrder } from "../testSupport/unclearShipOrder";
import { CONTRACT, DEST, MARKET, SHIP, T0, World } from "../testSupport/world";

const BASE = "/api/automation/v1/autopilot";
const SYSTEM = "X1-TEST";
const OTHER = "OTHER-2";

describe("work on a construction site (meta#589)", () => {
  jest.setTimeout(60_000);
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
    world.contract.fulfilled = true;
    world.volume = 20;
    world.chargesPurchases = true;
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
  const arm = (app: Express) => request(app).post(`${BASE}/arm`).set("Authorization", bearer()).send({ mode: "live" });
  const startApp = async (): Promise<Express> => {
    const app = await newApp();
    await arm(app);
    return app;
  };
  const restart = async (app: Express): Promise<Express> => {
    await stopSchedulers(app);
    apps = apps.filter((a) => a !== app);
    return startApp();
  };
  const tick = async (app: Express) => {
    await forceFleetTick(app);
    clock.advance(5000);
  };

  const tasks = () => new ShipTaskRepo(pool, clock);
  const row = async (ship = SHIP): Promise<ShipTask> => {
    const task = await tasks().get(ship);
    if (task === null) throw new Error("no row");
    return task;
  };
  const events = async (type: string) =>
    (await pool.query<{ detail: Record<string, unknown> }>("SELECT detail FROM event_log WHERE type = $1 ORDER BY id", [type])).rows.map((r) => r.detail);
  const sent = (action: string) => stub.calls.filter((c) => c.method === "POST" && c.url.endsWith(`/${action}`));
  const bought = () => sent("purchase").map((c) => (JSON.parse(c.body) as { units: number }).units);
  const supplies = () => sent("construction/supply");
  const setNumber = (n: number) => new ConstructionRepo(pool, clock).setShips(SYSTEM, n, null);
  const hold = (ship = SHIP, capacity = 40, units = 0) => {
    const s = world.ships.get(ship) ?? world.addShip(ship);
    s.cargo.capacity = capacity;
    world.load(s, units);
    return s;
  };
  const start = async (ship = SHIP, units = 40) => {
    await tasks().save(startConstructionTask(await tasks().getOrCreate(ship), { site: DEST, tradeSymbol: "IRON_ORE", market: MARKET, units, price: 10 }));
  };
  /** Ticks, with a reconcile every 200 s of game time, until `done`. */
  const drive = async (app: Express, done: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 300; i++) {
      if (await done()) return;
      await tick(app);
      if (i % 40 === 39) world.reconcile();
    }
    throw new Error("never done");
  };
  const count = async (type: string) => (await events(type)).length;
  const released = async () => (await events("construction_released")).map((e) => e.reason);
  const settle = async (app: Express, ticks = 30) => {
    for (let i = 0; i < ticks; i++) await tick(app);
  };

  /** One ship, a site that needs `required`, the number 1, its task written. */
  const setUp = async (required = 100, units = 40) => {
    world.setSite(required);
    hold();
    await setNumber(1);
    await start(SHIP, units);
  };

  it("buys in batches, flies to the site, supplies, and stays a member", async () => {
    await setUp();
    const app = await startApp();
    await drive(app, async () => (await count("construction_supplied")) > 0);
    await tick(app);
    expect(bought()).toEqual([20, 20]);
    expect(world.unitsSupplied).toBe(40);
    expect(await events("construction_supplied")).toMatchObject([{ shipSymbol: SHIP, units: 40, fulfilled: 40, required: 100 }]);
    expect(await events("construction_purchase")).toHaveLength(2);
    expect((await row()).constructionSite).toBe(DEST);
    expect(await new ConstructionRepo(pool, clock).highest(DEST, "IRON_ORE")).toBe(40);
    // No extra game read of the market: one live read for the stop.
    expect(world.freshReads).toEqual([MARKET]);
    const purchase = sent("purchase")[0];
    expect(purchase.headers["x-work-kind"]).toBe("construction");
    expect(purchase.headers["x-work-to"]).toBe(DEST);
  });

  it("never buys more than the site still needs", async () => {
    await setUp(10);
    const app = await startApp();
    await drive(app, () => world.unitsSupplied > 0);
    await settle(app);
    expect(bought()).toEqual([10]);
    expect(await released()).toEqual([]);
  });

  it("two ships take no more than the site needs between them", async () => {
    world.setSite(50);
    hold(SHIP);
    hold(OTHER);
    await setNumber(2);
    await start(SHIP);
    await start(OTHER);
    const app = await startApp();
    await drive(app, () => world.unitsSupplied >= 50);
    await settle(app);
    expect(bought().reduce((a, b) => a + b, 0)).toBe(50);
  });

  it("buys only a full batch that fits above the reserve floor, and leaves with what it has", async () => {
    await setUp();
    world.credits = 1300;
    await request(await startApp()).put("/api/automation/v1/planner/knobs/credit.reserveFloor").set("Authorization", bearer()).send({ value: 1000 }).expect(200);
    const app = apps[0];
    await drive(app, () => world.unitsSupplied > 0);
    expect(bought()).toEqual([20]);
    expect(world.credits).toBe(1100);
    expect(await events("construction_supplied")).toMatchObject([{ units: 20 }]);
  });

  it("buys nothing with the credits a ship purchase still unanswered may have taken (meta#518)", async () => {
    await setUp();
    world.credits = 1300;
    await unclearShipOrder(pool, 500); // holds 550 of the 300 above the floor
    await request(await startApp()).put("/api/automation/v1/planner/knobs/credit.reserveFloor").set("Authorization", bearer()).send({ value: 1000 }).expect(200);
    await drive(apps[0], async () => (await released()).length > 0);
    expect(await released()).toEqual(["reserve-floor"]);
    expect(bought()).toEqual([]);
  });

  it("releases a ship that cannot pay for one unit, with nothing bought", async () => {
    await setUp();
    world.credits = 5;
    const app = await startApp();
    await drive(app, async () => (await released()).length > 0);
    expect(await released()).toEqual(["reserve-floor"]);
    expect(bought()).toEqual([]);
    expect((await row()).constructionSite).toBeUndefined();
  });

  it("lets income trickle in without buying a unit at a time", async () => {
    await setUp();
    world.credits = 10;
    const app = await startApp();
    for (let i = 0; i < 40; i++) {
      await tick(app);
      world.credits += 10;
    }
    expect(bought()).toEqual([]);
    expect(await released()).toEqual(["reserve-floor"]);
  });

  const floor = (app: Express, value: number) =>
    request(app).put("/api/automation/v1/planner/knobs/credit.reserveFloor").set("Authorization", bearer()).send({ value }).expect(200);

  it("gives back the units it leaves without, so that another ship takes them", async () => {
    await setUp(40);
    world.credits = 200;
    const app = await startApp();
    await floor(app, 0);
    await drive(app, () => bought().length === 1);
    await settle(app, 1);
    expect((await row()).constructionUnits).toBe(20);
  });

  it("never spends the money another construction ship has yet to spend", async () => {
    world.setSite(200);
    hold(SHIP);
    hold(OTHER);
    await setNumber(2);
    await start(SHIP);
    await start(OTHER);
    // The other has taken its load and is still on the way to buy it.
    await tasks().save({ ...(await row(OTHER)), waitingUntil: new Date(T0.getTime() + 3_600_000) });
    world.credits = 1400;
    const app = await startApp();
    await floor(app, 1000);
    await drive(app, async () => (await released()).length > 0);
    expect(await released()).toEqual(["reserve-floor"]);
    expect(bought()).toEqual([]);
  });

  it("holds nothing back for units another ship has aboard already", async () => {
    world.setSite(200);
    hold(SHIP);
    hold(OTHER, 40, 40);
    await setNumber(2);
    await start(SHIP);
    await start(OTHER);
    // On its way still: its 40 are aboard and not to be paid again.
    await tasks().save({ ...(await row(OTHER)), phase: "CONSTRUCTION_TRAVEL_TO_MARKET", waitingUntil: new Date(T0.getTime() + 3_600_000) });
    world.credits = 1200;
    const app = await startApp();
    await floor(app, 1000);
    await drive(app, () => bought().length > 0);
    expect(bought()).toEqual([20]);
  });

  it("counts the price on the spot, not the one the cycle was planned with", async () => {
    await setUp();
    world.markets[0].price = 50;
    world.credits = 1500;
    const app = await startApp();
    await floor(app, 1000);
    await drive(app, async () => (await released()).length > 0);
    expect(bought()).toEqual([]);
  });

  it("counts what it last paid where that is more than the price on record", async () => {
    await setUp();
    const answer = world.answer;
    world.answer = (req) => {
      const buying = req.method === "POST" && req.url.endsWith("/purchase");
      if (buying) world.markets[0].price = 50;
      const answered = answer(req);
      if (buying) world.markets[0].price = 10;
      return answered;
    };
    world.credits = 2400;
    const app = await startApp();
    await floor(app, 1000);
    await drive(app, () => world.unitsSupplied > 0);
    expect(bought()).toEqual([20]);
    expect(world.credits).toBe(1400);
  });

  /** From now on the spot read is refused; the reads made, whatever their answer. */
  const marketUnreadable = () => {
    const answer = world.answer;
    const reads: string[] = [];
    world.answer = (req) => {
      if (!req.url.includes("forceRefresh=true")) return answer(req);
      reads.push(req.url);
      return { status: 503, body: { error: { message: "down" } } };
    };
    return reads;
  };
  const MINUTES_6 = 6 * 60_000;

  it("reads the market at most twice a stop, then waits with an empty hold for a newer row (meta#607)", async () => {
    await setUp(40);
    const reads = marketUnreadable();
    const app = await startApp();
    await settle(app);
    expect(reads).toHaveLength(2);
    expect(bought()).toEqual([]);
    expect((await row()).phase).toBe("CONSTRUCTION_BUY");
    // Somebody else's read lands in the store.
    world.markets[0].readAt = clock.now().toISOString();
    await drive(app, () => bought().length > 0);
    expect(reads).toHaveLength(2);
  });

  it("reads a price older than 5 minutes again before the next batch (meta#607)", async () => {
    await setUp();
    const app = await startApp();
    await drive(app, () => bought().length === 1);
    clock.advance(MINUTES_6);
    await drive(app, () => bought().length === 2);
    expect(world.freshReads).toHaveLength(2);
  });

  it("brings what is aboard where the price is old and cannot be read again (meta#607)", async () => {
    await setUp();
    const app = await startApp();
    await drive(app, () => bought().length === 1);
    const reads = marketUnreadable();
    clock.advance(MINUTES_6);
    await drive(app, () => reads.length === 1);
    // The failed read was the stop's last; five minutes on, what was paid before it no longer stands in.
    clock.advance(MINUTES_6);
    await drive(app, () => world.unitsSupplied > 0);
    expect(reads).toHaveLength(1);
    expect(bought()).toEqual([20]);
    expect(world.unitsSupplied).toBe(20);
  });

  it("buys only on a price seen in the last 5 minutes, through pauses, failed reads and restarts, with two live reads a stop at most (meta#607)", async () => {
    world.volume = 10;
    await setUp(4000);
    const answer = world.answer;
    let failing = false;
    let reads = 0;
    let seenHere = -Infinity;
    const tooOld: number[] = [];
    const tally = { purchases: 0, failedReads: 0, restarts: 0, pauses: 0, mostReads: 0 };
    world.answer = (req) => {
      const live = req.url.includes("forceRefresh=true");
      if (live) {
        tally.mostReads = Math.max(tally.mostReads, ++reads);
        if (failing) {
          tally.failedReads++;
          return { status: 503, body: { error: { message: "down" } } };
        }
      }
      // A new stop: the ship has left the market.
      if (req.method === "POST" && /\/(navigate|construction\/supply)$/.test(req.url)) [reads, seenHere] = [0, -Infinity];
      const buying = req.method === "POST" && req.url.endsWith("/purchase");
      if (buying) {
        const age = clock.now().getTime() - Math.max(seenHere, Date.parse(world.markets[0].readAt));
        if (age > 5 * 60_000) tooOld.push(age);
        tally.purchases++;
      }
      const answered = answer(req);
      if (live || buying) seenHere = clock.now().getTime();
      return answered;
    };
    // Any fixed sequence that mixes the events.
    let seed = 7;
    const chance = (p: number) => (seed = (seed * 48271) % 2147483647) / 2147483647 < p;

    let app = await startApp();
    for (let i = 0; i < 700; i++) {
      if ((await row()).taskKind !== "construction") await start();
      if (chance(0.3)) clock.advance(6 * 60_000);
      if (chance(0.3)) failing = !failing;
      // Somebody else reads the market now and then.
      if (!failing && chance(0.05)) world.markets[0].readAt = clock.now().toISOString();
      if (chance(0.03)) {
        app = await restart(app);
        tally.restarts++;
      }
      if (chance(0.03)) {
        await request(app).post(`${BASE}/pause`).set("Authorization", bearer()).expect(200);
        clock.advance(6 * 60_000);
        await tick(app);
        await arm(app);
        tally.pauses++;
      }
      await tick(app);
      if (i % 40 === 39) world.reconcile();
    }
    expect(tooOld).toEqual([]);
    expect(tally.mostReads).toBe(2);
    expect(Math.min(tally.purchases, tally.failedReads, tally.restarts, tally.pauses)).toBeGreaterThan(9);
  }, 170_000);

  it("notes an answered purchase as a price seen at the stop (meta#607)", async () => {
    // The second of four batches is bought without a read of its own.
    world.volume = 10;
    await setUp();
    const app = await startApp();
    await drive(app, () => bought().length === 2);
    expect((await row()).stopSeenAt).toEqual(new Date(clock.now().getTime() - 5000));
  });

  it("buys nothing at a market that shows no trade volume", async () => {
    await setUp();
    world.volume = undefined;
    const app = await startApp();
    await drive(app, async () => (await released()).length > 0);
    expect(bought()).toEqual([]);
  });

  it("is not held back by the units another site's ships have taken", async () => {
    await setUp(40);
    hold(OTHER);
    await start(OTHER);
    await tasks().save({ ...(await row(OTHER)), constructionSite: "X1-OTHER-GATE", destinationWaypoint: "X1-OTHER-GATE", constructionUnits: 40 });
    world.ships.delete(OTHER);
    const app = await startApp();
    await drive(app, () => bought().length === 2);
    expect(bought()).toEqual([20, 20]);
  });

  it("supplies no more than the site is known to need", async () => {
    world.setSite(100);
    hold(SHIP, 40, 40);
    await setNumber(1);
    await start();
    world.site = { isComplete: false, materials: [{ tradeSymbol: "IRON_ORE", required: 100, fulfilled: 90 }] };
    world.readSite();
    world.handOverLost = true;
    const app = await startApp();
    await drive(app, () => world.unitsSupplied > 0);
    expect(supplies().map((c) => (JSON.parse(c.body) as { units: number }).units)).toEqual([10]);
    expect(await new ConstructionRepo(pool, clock).highest(DEST, "IRON_ORE")).toBe(100);
  });

  it("releases an empty ship at once when its material is finished and the site is not", async () => {
    await setUp(40);
    world.site = {
      isComplete: false,
      materials: [{ tradeSymbol: "IRON_ORE", required: 40, fulfilled: 40 }, { tradeSymbol: "FAB_MATS", required: 40, fulfilled: 0 }],
    };
    world.readSite();
    const app = await startApp();
    await drive(app, async () => (await released()).length > 0);
    expect(await released()).toEqual(["material-complete"]);
    expect(sent("navigate")).toEqual([]);
  });

  it("delivers what is aboard when the market refuses the rest of the load", async () => {
    await setUp();
    world.faults.push({ action: "purchase", nth: 2, status: 400 }, { action: "purchase", nth: 3, status: 400 });
    const app = await startApp();
    await drive(app, () => world.unitsSupplied > 0);
    expect(world.unitsSupplied).toBe(20);
    expect(sent("purchase")).toHaveLength(3);
  });

  it("buys no refused material again before the site is read", async () => {
    await setUp(100);
    world.refused.set("construction", 400);
    const app = await startApp();
    await drive(app, async () => (await count("construction_leftover")) > 0);
    await request(app).post(`${BASE}/ships/${SHIP}/autopilot`).set("Authorization", bearer()).expect(200);
    hold();
    await start();
    await drive(app, async () => (await released()).length > 0);
    expect(world.unitsBought).toBe(40);
  });

  it("gives up a supply answered 404, after a few tries and with an event", async () => {
    await setUp(100);
    world.refused.set("construction", 404);
    const app = await startApp();
    await drive(app, async () => (await count("construction_leftover")) > 0);
    await settle(app);
    expect(await events("construction_leftover")).toEqual([expect.objectContaining({ reason: "refused" })]);
    expect(await count("construction_supply_refused")).toBe(1);
    expect(supplies()).toHaveLength(5);
  });

  it("gives a supply answered 404 its five tries also once the number is 0: deliver first, then release", async () => {
    await setUp(100);
    world.refused.set("construction", 404);
    const app = await startApp();
    await drive(app, () => supplies().length === 1);
    await setNumber(0);
    await settle(app, 30);
    expect(supplies()).toHaveLength(5);
    expect(await events("construction_leftover")).toEqual([expect.objectContaining({ reason: "refused" })]);
  });

  it("counts only refusals of the supply itself: a 404 after four 429s is the first", async () => {
    await setUp();
    for (const nth of [1, 2, 3, 4]) world.faults.push({ action: "construction", nth, status: 429 });
    world.faults.push({ action: "construction", nth: 5, status: 404 });
    const app = await startApp();
    await drive(app, async () => world.unitsSupplied === 40 || (await count("construction_supply_refused")) > 0);
    expect(world.unitsSupplied).toBe(40);
    expect(await count("construction_supply_refused")).toBe(0);
  });

  it("keeps no member when its own supply finishes the site", async () => {
    await setUp(40);
    const app = await startApp();
    await drive(app, () => world.unitsSupplied === 40);
    await settle(app, 3);
    expect((await row()).constructionSite).toBeUndefined();
    expect(await new ConstructionRepo(pool, clock).workers(DEST, 1)).toEqual([]);
  });

  it("blocks the material when a ship with a supply without answer is gone", async () => {
    world.setSite(80);
    world.handOverLost = true;
    hold();
    // A fleet read with no ship at all releases nothing.
    hold(OTHER);
    await setNumber(1);
    await start();
    world.faults.push({ action: "construction", carried: true, late: true });
    const app = await startApp();
    await drive(app, () => supplies().length === 1);
    world.ships.delete(SHIP);
    await tick(app);
    world.reconcile();
    clock.advance(200_000);
    world.reconcile();
    await settle(app, 30);
    expect((await pool.query("SELECT trade_symbol FROM construction_block WHERE waypoint = $1", [DEST])).rows).toEqual([{ trade_symbol: "IRON_ORE" }]);
  });

  it("takes units under the site's lock, one ship at a time", async () => {
    await setUp();
    const task = await row();
    const site = { isComplete: false, materials: [{ tradeSymbol: "IRON_ORE", required: 100, fulfilled: 0 }], readAt: T0.toISOString() };
    const clients = { getStoredConstruction: () => Promise.resolve({ symbol: DEST, site }) } as unknown as GameClients;
    const ship = world.ship as unknown as ShipSnapshot;
    const guard = constructionGuard({ pool, clock, clients, contracts: new ContractRepo(pool, clock), task, ship, fleet: [ship] });
    let taken: number | undefined;
    const other = await pool.connect();
    try {
      await other.query("BEGIN");
      await other.query("SELECT 1 FROM construction_setting WHERE system_symbol = $1 FOR UPDATE", [SYSTEM]);
      const reserving = guard.reserve(40, 10).then((units) => (taken = units));
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(taken).toBeUndefined();
      await other.query("COMMIT");
      await reserving;
      expect(taken).toBe(40);
    } finally {
      other.release();
    }
  });

  it.each(["taken by hand", "gone"])("keeps the units of a lost supply counted when the ship is then %s", async (how) => {
    world.setSite(80);
    world.handOverLost = true;
    hold(SHIP);
    hold(OTHER, 80);
    await setNumber(2);
    await start();
    world.faults.push({ action: "construction", carried: true, late: true });
    const app = await startApp();
    await drive(app, () => supplies().length === 1);
    if (how === "gone") world.ships.delete(SHIP);
    else await request(app).post(`${BASE}/ships/${SHIP}/manual`).set("Authorization", bearer()).expect(200);
    await start(OTHER, 80);
    await settle(app, 30);
    world.reconcile();
    clock.advance(200_000);
    world.reconcile();
    await settle(app, 30);
    expect(world.unitsBought).toBeLessThanOrEqual(80);
  });

  it("holds back what a contract ship has yet to buy", async () => {
    await setUp();
    hold(OTHER);
    world.contract = { ...world.contract, fulfilled: false };
    world.contract.terms.deliver[0].unitsRequired = 40;
    const contracts = new ContractRepo(pool, clock);
    await contracts.record({
      contractId: CONTRACT, tradeSymbol: "IRON_ORE", destinationWaypoint: DEST, unitsRequired: 40, totalPayment: 91_000,
      status: "accepted", expectedProfit: 80_000, cycleHours: 1, travelDistance: 40, procurementMarket: MARKET, operatorAccepted: false,
    });
    const claimed = await contracts.claim(CONTRACT);
    if (claimed === null) throw new Error("not claimed");
    await tasks().save({ ...startContractTask(await tasks().getOrCreate(OTHER), claimed), phase: "CONTRACT_PURCHASE" });
    // After its first 20 the contract ship still has 20 x 275 to spend: with 10 500 left and a floor of 5 000, nothing is free.
    world.credits = 10_700;
    const app = await startApp();
    await drive(app, async () => (await released()).length > 0);
    expect(sent("purchase").filter((c) => c.url.includes(SHIP))).toEqual([]);
    // Later, with the contract bought, Live may pick it again: never below the floor, and not in circles.
    await settle(app);
    expect(await released()).toEqual(["reserve-floor"]);
    expect(world.credits).toBeGreaterThanOrEqual(5000);
  });

  it("counts its own supplies where the site's store never got them", async () => {
    world.setSite(30);
    hold(SHIP, 20);
    await setNumber(1);
    await start(SHIP, 20);
    world.handOverLost = true;
    const app = await startApp();
    await drive(app, () => world.unitsSupplied === 20);
    await settle(app, 3);
    await start(SHIP, 20);
    await drive(app, () => world.unitsSupplied === 30);
    expect(bought()).toEqual([20, 10]);
  });

  it("releases a pinned member when its cycle is over", async () => {
    await setUp();
    const app = await startApp();
    await drive(app, () => bought().length === 1);
    await request(app).post(`${BASE}/ships/${SHIP}/pin`).set("Authorization", bearer()).send({ kind: "mining" }).expect(200);
    await drive(app, async () => (await released()).length > 0);
    expect(world.unitsSupplied).toBe(40);
    expect(await released()).toEqual(["pinned"]);
  });

  it("releases a ship whose mode cannot reach the site and come back, with nothing bought", async () => {
    await setUp();
    world.ship.nav.flightMode = "BURN";
    world.ship.fuel = { current: 30, capacity: 30 };
    const app = await startApp();
    await drive(app, async () => (await released()).length > 0);
    expect(await released()).toEqual(["out-of-range"]);
    expect(bought()).toEqual([]);
  });

  it("does not blame the site for a way that a fuel row it could not read may open", async () => {
    await setUp();
    world.ship.nav.flightMode = "BURN";
    world.ship.fuel = { current: 30, capacity: 30 };
    const answer = world.answer;
    world.answer = (req) => (req.url.startsWith("/systems/X1-TEST/markets") && !req.url.startsWith("/systems/X1-TEST/markets/") ? { status: 503, body: {} } : answer(req));
    const app = await startApp();
    await settle(app, 10);
    expect(await released()).toEqual([]);
    expect(bought()).toEqual([]);
    expect((await row()).constructionSite).toBe(DEST);
  });

  it("takes the units of a settled lost supply off the ship's own, also while paused", async () => {
    // The site needs 20 of the 40 aboard, so the ship goes on with its cycle after the supply.
    world.setSite(20);
    world.handOverLost = true;
    hold(SHIP, 40, 40);
    await setNumber(1);
    await start();
    await tasks().save({ ...(await row()), phase: "CONSTRUCTION_TRAVEL_TO_SITE" });
    world.faults.push({ action: "construction", carried: true, late: true });
    const app = await startApp();
    await drive(app, () => supplies().length === 1);
    await request(app).post(`${BASE}/pause`).set("Authorization", bearer()).expect(200);
    clock.advance(200_000);
    world.reconcile();
    await settle(app, 3);
    expect(await count("trade_unclear_settled")).toBe(1);
    expect((await row()).constructionUnits).toBe(20);
  });

  describe("an unclear purchase", () => {
    it.each([
      ["carried out", true, false],
      ["carried out, the copy late", true, true],
      ["not carried out", false, false],
    ])("%s: bought exactly once, also over a restart", async (_name, carried, late) => {
      await setUp(100, 20);
      hold(SHIP, 20);
      world.faults.push({ action: "purchase", carried, late });
      let app = await startApp();
      await drive(app, () => sent("purchase").length === 1);
      app = await restart(app);
      await drive(app, () => world.unitsSupplied > 0);
      expect(world.unitsBought).toBe(20);
      expect(world.unitsSupplied).toBe(20);
      expect(bought()).toHaveLength(carried ? 1 : 2);
    });
  });

  describe("an unclear supply", () => {
    it.each([
      ["carried out", true, false, false],
      ["carried out, the copy late", true, true, false],
      ["carried out, the site's numbers lost with it", true, false, true],
      ["not carried out", false, false, false],
    ])("%s: supplied exactly once, also over a restart", async (_name, carried, late, handOverLost) => {
      // The site needs just this load, so Live starts no further cycle after it.
      await setUp(40);
      world.handOverLost = handOverLost;
      world.faults.push({ action: "construction", carried, late });
      let app = await startApp();
      await drive(app, () => supplies().length === 1);
      app = await restart(app);
      await drive(app, async () => (await count("trade_unclear_settled")) > 0 || world.unitsSupplied === 40);
      await settle(app);
      expect(world.unitsSupplied).toBe(40);
      expect(world.ship.cargo.units).toBe(0);
      expect(supplies()).toHaveLength(carried ? 1 : 2);
    });

    it("that happened blocks the material until the site is read again", async () => {
      await setUp(100);
      world.handOverLost = true;
      world.faults.push({ action: "construction", carried: true });
      const app = await startApp();
      await drive(app, async () => (await count("trade_unclear_settled")) > 0);
      await settle(app, 5);
      expect((await row()).constructionUnits ?? 0).toBe(0);
      // The stored site still says 0 supplied: a new cycle buys nothing on it.
      hold();
      await start();
      await drive(app, async () => (await released()).length > 0);
      expect(await released()).toEqual(["nothing-to-bring"]);
      expect(world.unitsBought).toBe(40);
      clock.advance(1000);
      world.readSite();
      await start();
      await drive(app, () => world.unitsSupplied === 80);
    });
  });

  it("releases the ship when somebody else finishes the site on the way, the goods named and kept: the ship goes to the operator", async () => {
    await setUp(40);
    const app = await startApp();
    await drive(app, () => sent("navigate").length > 0);
    world.site = { isComplete: true, materials: [{ tradeSymbol: "IRON_ORE", required: 40, fulfilled: 40 }] };
    world.readSite();
    await drive(app, async () => (await count("construction_leftover")) > 0);
    await settle(app);
    expect(await events("construction_leftover")).toEqual([
      { shipSymbol: SHIP, waypoint: DEST, reason: "site-complete", tradeSymbol: "IRON_ORE", units: 40 },
    ]);
    expect(supplies()).toEqual([]);
    expect(world.ship.cargo.units).toBe(40);
  });

  it("gives up a refused material after the second refusal and keeps the goods", async () => {
    await setUp(100);
    world.refused.set("construction", 400);
    const app = await startApp();
    await drive(app, async () => (await count("construction_leftover")) > 0);
    await settle(app);
    expect(await events("construction_leftover")).toEqual([expect.objectContaining({ reason: "refused", units: 40 })]);
    expect(await count("construction_supply_refused")).toBe(1);
    expect(supplies()).toHaveLength(2);
    expect(world.ship.cargo.units).toBe(40);
  });

  describe("the number lowered", () => {
    it("to 0 in flight with an empty hold: released where it lands, nothing bought", async () => {
      await setUp();
      world.ship.nav.waypointSymbol = DEST;
      const app = await startApp();
      await drive(app, () => sent("navigate").length > 0);
      await setNumber(0);
      await drive(app, async () => (await released()).length > 0);
      expect(await released()).toEqual(["number-lowered"]);
      expect(bought()).toEqual([]);
      expect(sent("navigate")).toHaveLength(1);
    });

    it("to 0 with part of the load aboard: what is aboard is delivered, no more is bought, then released", async () => {
      await setUp();
      const app = await startApp();
      await drive(app, () => bought().length === 1);
      await setNumber(0);
      await drive(app, async () => (await released()).length > 0);
      expect(bought()).toEqual([20]);
      expect(world.unitsSupplied).toBe(20);
      expect(await released()).toEqual(["number-lowered"]);
      expect((await row()).constructionSite).toBeUndefined();
    });

    it("from 2 to 1 with both empty: the last by symbol leaves", async () => {
      world.setSite(200);
      hold(SHIP);
      hold(OTHER);
      await setNumber(2);
      await start(SHIP);
      await start(OTHER);
      await setNumber(1);
      const app = await startApp();
      await drive(app, async () => (await released()).length > 0);
      await settle(app, 5);
      expect((await events("construction_released")).map((e) => e.shipSymbol)).toEqual([OTHER]);
    });

    it("from 2 to 1: the empty ship leaves first, also where it sorts first", async () => {
      world.setSite(100);
      hold(SHIP);
      hold(OTHER, 40, 40);
      await setNumber(2);
      await start(SHIP);
      await start(OTHER);
      await tasks().save({ ...(await row(OTHER)), phase: "CONSTRUCTION_TRAVEL_TO_SITE" });
      await setNumber(1);
      const app = await startApp();
      await drive(app, () => world.unitsSupplied === 40);
      await settle(app, 5);
      expect((await events("construction_released")).map((e) => e.shipSymbol)).toEqual([SHIP]);
    });

    it("from 2 to 1: the ship with nothing aboard leaves first", async () => {
      world.setSite(100);
      hold(SHIP, 40, 40);
      hold(OTHER);
      await setNumber(2);
      await start(SHIP);
      await tasks().save({ ...(await row()), phase: "CONSTRUCTION_TRAVEL_TO_SITE" });
      await start(OTHER);
      await setNumber(1);
      const app = await startApp();
      await drive(app, () => world.unitsSupplied === 40);
      await settle(app, 5);
      expect((await events("construction_released")).map((e) => e.shipSymbol)).toEqual([OTHER]);
    });
  });

  it("goes on after a restart at every step, buying and supplying once", async () => {
    await setUp();
    let app = await startApp();
    for (let i = 0; i < 40 && world.unitsSupplied === 0; i++) {
      await tick(app);
      app = await restart(app);
    }
    expect(bought()).toEqual([20, 20]);
    expect(supplies()).toHaveLength(1);
    expect(world.unitsSupplied).toBe(40);
  });

  it("releases a ship taken by hand from the site", async () => {
    await setUp();
    const app = await startApp();
    await request(app).post(`${BASE}/ships/${SHIP}/manual`).set("Authorization", bearer()).expect(200);
    expect((await row()).constructionSite).toBeUndefined();
  });

  describe("membership ends on every way out", () => {
    /** A member between two cycles, as a confirmed cycle's end leaves it. */
    const idleMember = async (ship = SHIP) => {
      await start(ship);
      await tasks().save({ ...idleTask(await row(ship)), constructionSite: DEST });
    };
    const site = async (ship = SHIP) => (await row(ship)).constructionSite;
    const post = (app: Express, path: string, body: object = {}) =>
      request(app).post(`${BASE}/ships/${path}`).set("Authorization", bearer()).send(body).expect(200);
    const fleetOf = (...ships: string[]) => {
      for (const ship of ships) hold(ship);
    };

    const WAYS: [string, (app: Express) => Promise<unknown>][] = [
      ["taken by hand", (app) => post(app, `${SHIP}/manual`)],
      ["pinned", (app) => post(app, `${SHIP}/pin`, { kind: "mining" })],
      ["gone from the fleet", async (app) => {
        world.ships.delete(SHIP);
        await tick(app);
        world.reconcile();
        await settle(app, 3);
      }],
      ["given other work", async () => {
        await tasks().save(startContractTask(await row(), { contractId: CONTRACT } as ContractRecord));
      }],
      ["the number lowered", () => setNumber(0)],
      ["the site finished", () =>
        withTransaction(pool, (client) =>
          recordSite(client, DEST, { readAt: clock.now().toISOString(), materials: [{ tradeSymbol: "IRON_ORE", required: 100, fulfilled: 100 }] })
        )],
      ["the game reset", () => withTransaction(pool, (client) => resetConstruction(client, clock))],
    ];

    it.each(WAYS)("%s", async (_way, leave) => {
      world.setSite(100);
      fleetOf(SHIP, OTHER);
      await setNumber(1);
      await idleMember();
      const app = await startApp();
      await leave(app);
      expect(await site()).toBeUndefined();
    });

    it("lowering the number keeps as many members as it has places", async () => {
      world.setSite(100);
      fleetOf(SHIP, OTHER);
      await setNumber(2);
      await idleMember();
      await idleMember(OTHER);
      await setNumber(1);
      expect([await site(), await site(OTHER)]).toEqual([DEST, undefined]);
    });
  });

});
