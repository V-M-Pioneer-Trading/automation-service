/**
 * @file meta#484: in shadow, one confirmed cycle of one ship runs, and nothing else does. The real game clients run
 * against one recording HTTP stub, over real Postgres. Every "nothing is sent" test shows that the ticks ran and that
 * the same rig sends once it may.
 */

import type { Express } from "express";
import type { Pool, PoolClient } from "pg";
import request from "supertest";
import { startConfirmedCycle, type ConfirmedCycles } from "../confirmedCycles";
import { ContractRepo } from "../contractRepo";
import { startContractTask } from "../contractTask";
import { createPool, migrate } from "../db";
import { startMiningTask } from "../miningTask";
import { startScoutTask } from "../scoutTask";
import { autopilotRestored, stopSchedulers } from "../server";
import { isIdle, ShipTaskRepo, type ShipTask } from "../shipTaskRepo";
import { withTransaction } from "../transaction";
import { forceFleetTick, stopBackgroundSchedulers } from "../testSupport/appHooks";
import { bearer } from "../testSupport/authTokens";
import { createTestApp } from "../testSupport/createTestApp";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { makeFlakyPool } from "../testSupport/flakyPool";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Stub } from "../testSupport/stubServers";
import { BELT, CONTRACT, DEST, MARKET, SHIP, T0, World } from "../testSupport/world";

const BASE = "/api/automation/v1/autopilot";
const OTHER = "OTHER-2";
const BUYER = "BUYER-3";

describe("a confirmed cycle (meta#484)", () => {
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
    jest.restoreAllMocks();
  });

  const newApp = async (db: Pool = pool): Promise<Express> => {
    const app = createTestApp(db, clock, {
      agentServiceUrl: stub.url,
      fleetServiceUrl: stub.url,
      navigationServiceUrl: stub.url,
      marketServiceUrl: stub.url,
      schedulerIntervalMs: 100_000,
      replanIntervalMs: 100_000_000,
    });
    apps.push(app);
    await autopilotRestored(app);
    return app;
  };
  const post = (app: Express, path: string, body: object = {}) => request(app).post(`${BASE}/${path}`).set("Authorization", bearer()).send(body);
  const arm = (app: Express, mode: "live" | "shadow" = "shadow") => post(app, "arm", { mode });
  const startApp = async (mode: "live" | "shadow" = "shadow"): Promise<Express> => {
    const app = await newApp();
    await arm(app, mode);
    return app;
  };
  /** The old process stops without an abort; the new one restores from the same database. */
  const restart = async (app: Express): Promise<Express> => {
    await stopSchedulers(app);
    apps = apps.filter((a) => a !== app);
    return newApp();
  };

  const tick = async (app: Express, times = 1) => {
    for (let i = 0; i < times; i++) {
      await forceFleetTick(app);
      clock.advance(5000);
    }
  };
  const until = async (app: Express, done: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 200; i++) {
      if (await done()) return;
      await tick(app);
    }
    throw new Error("never done");
  };

  /** Ticks until the game has the first `action` and has not answered it. */
  const heldAt = async (app: Express, action: string) => {
    const release = world.hold(action);
    for (let i = 0; i < 50; i++) {
      const state = { done: false };
      const ticking = tick(app).then(() => {
        state.done = true;
      });
      while (!state.done && sent(action).length === 0) await new Promise((r) => setImmediate(r));
      if (sent(action).length > 0) return { release, ticking };
    }
    throw new Error("never sent");
  };

  const tasks = () => new ShipTaskRepo(pool, clock);
  const row = async (ship = SHIP): Promise<ShipTask> => {
    const task = await tasks().get(ship);
    if (task === null) throw new Error("no row");
    return task;
  };
  const rows = async (): Promise<unknown[]> => (await pool.query<Record<string, unknown>>("SELECT * FROM ship_task ORDER BY ship_symbol")).rows;
  const contractRow = async () => (await pool.query("SELECT status, units_required FROM contract")).rows[0] as { status: string; units_required: number };
  const posts = () => stub.calls.filter((c) => c.method === "POST");
  const sent = (action: string) => posts().filter((c) => c.url.endsWith(`/${action}`));
  const reads = (url: string) => stub.calls.filter((c) => c.method === "GET" && c.url === url).length;
  const events = async (type: string) =>
    (await pool.query("SELECT detail FROM event_log WHERE type = $1 ORDER BY id", [type])).rows.map((r) => (r as { detail: Record<string, unknown> }).detail);
  const endings = async () => (await events("cycle_ended")).map((e) => e.outcome);
  const stampOf = async (app: Express, ship = SHIP) => {
    const res = await request(app).get("/api/automation/v1/planner/evaluation").query({ ships: ship });
    return (res.body as { evaluations: { stamp: string }[] }).evaluations[0].stamp;
  };
  const taskRead = async (app: Express, ship = SHIP) =>
    ((await request(app).get(`${BASE}/ships/${ship}`)).body as { task: unknown }).task as { confirmedCycle: string; pauseState: string | null; phase: string; contractId: string | null };
  const handControl = async (app: Express) => (await request(app).get(`${BASE}/ships/${SHIP}/hand-control`)).body as { allowed: boolean; reason: string | null };

  /** What the press does (task 3): the row is already written; mark it, then register. */
  const confirm = async (app: Express, ship = SHIP) => {
    const cycle = await withTransaction(pool, (client) => startConfirmedCycle(client, clock, ship, { actor: "user_op", continued: false }));
    (app.locals.confirmedCycles as ConfirmedCycles).start(ship, cycle);
    return cycle;
  };

  const seedContract = async (unitsRequired = 100, fields: Partial<ShipTask> = {}, ship = SHIP) => {
    world.contract.terms.deliver[0].unitsRequired = unitsRequired;
    const contracts = new ContractRepo(pool, clock);
    await contracts.record({
      contractId: CONTRACT,
      tradeSymbol: "IRON_ORE",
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
    const claimed = await contracts.claim(CONTRACT);
    if (claimed === null) throw new Error("not claimed");
    await tasks().save({ ...startContractTask(await tasks().getOrCreate(ship), claimed), ...fields });
  };
  const seedMining = async (ship = SHIP) => {
    await tasks().save(startMiningTask(await tasks().getOrCreate(ship), BELT));
  };

  describe("nothing without a press", () => {
    it("armed shadow sends nothing and writes nothing, over idle ships, an open offer and a task Live left at its purchase", async () => {
      world.addShip(OTHER);
      world.addShip(BUYER);
      world.addOffer("cmoffer000000000000000001");
      world.fieldType = "ASTEROID_FIELD";
      await seedContract(100, { phase: "CONTRACT_PURCHASE", cycleId: "left-by-live" }, BUYER);
      const app = await startApp();
      const before = await rows();

      await tick(app, 20);

      expect(reads("/copy/ships")).toBeGreaterThanOrEqual(20);
      expect(posts()).toEqual([]);
      expect(await rows()).toEqual(before);
      await confirm(app, BUYER); // the same rig does send once it may
      await tick(app);
      expect(sent("purchase")).toHaveLength(1);
    });

    it("sends nothing after a restart, not even once shadow is armed again, until a new press", async () => {
      let app = await startApp();
      await seedContract();
      await confirm(app);
      await until(app, () => sent("purchase").length === 1);

      app = await restart(app);
      const before = posts().length;
      await tick(app, 20);
      await arm(app);
      await tick(app, 20);

      expect(posts()).toHaveLength(before);
      expect((await taskRead(app)).confirmedCycle).toBe("interrupted");
      await confirm(app);
      await tick(app);
      expect(posts().length).toBeGreaterThan(before);
    });

    it("does not drive a row that carries another identity than the confirmed one", async () => {
      const app = await startApp();
      await seedContract(100, { phase: "CONTRACT_PURCHASE" });
      await confirm(app);
      await tasks().save({ ...(await row()), cycleId: "another-cycle" });

      await tick(app, 20);

      expect(reads("/copy/ships")).toBeGreaterThanOrEqual(20);
      expect(posts()).toEqual([]);
      (app.locals.confirmedCycles as ConfirmedCycles).start(SHIP, "another-cycle");
      await tick(app);
      expect(sent("purchase")).toHaveLength(1);
    });

    it("drives only the confirmed ship: no discovery, no assignment, a preview for the other", async () => {
      world.addShip(OTHER);
      world.addOffer("cmoffer000000000000000001");
      world.fieldType = "ASTEROID_FIELD";
      const app = await startApp();
      await seedMining();
      await confirm(app);

      await until(app, async () => isIdle(await row()));

      // The one other send is the finished cycle's report (meta#492).
      expect(posts().every((c) => c.url === "/earnings/cycles" || c.url.startsWith(`/ships/${SHIP}/`))).toBe(true);
      expect(await tasks().get(OTHER)).toBeNull();
      expect((await events("planner_shadow_assignment")).map((e) => e.shipSymbol)).toContain(OTHER);
      expect(await events("planner_assignment")).toEqual([]);
    });
  });

  describe("one cycle", () => {
    it("is one delivery of a contract of 100: one purchase, one delivery, then nothing", async () => {
      const app = await startApp();
      await seedContract(100);
      await confirm(app);

      await until(app, async () => isIdle(await row()));
      const marketReads = reads(`/waypoints/${MARKET}/market`) + reads("/copy/contracts");
      const contract = await contractRow();
      await tick(app, 60);

      expect(sent("purchase")).toHaveLength(1);
      expect(sent("deliver")).toHaveLength(1);
      expect(contract).toEqual({ status: "accepted", units_required: 60 });
      expect(await contractRow()).toEqual(contract);
      expect(await endings()).toEqual(["completed"]);
      expect((await events("cycle_confirmed"))[0]).toMatchObject({ shipSymbol: SHIP, kind: "contract", target: CONTRACT, actor: "user_op", continued: false });
      // Only the shadow preview reads again, and it reads stored rows only: a market and, while a row is accepted, the contracts (meta#473).
      // So does the rule that asks for a contract, at most once per 30 s (meta#511).
      expect(reads(`/waypoints/${MARKET}/market`) + reads("/copy/contracts") - marketReads).toBeLessThanOrEqual(130);
      expect((await taskRead(app)).confirmedCycle).toBe("none");
    });

    it("buys nothing for a delivery its flight mode cannot reach, and ends out of range (meta#490)", async () => {
      // 20 to the delivery point: 40 in BURN, on a tank of 30.
      world.ship.nav.flightMode = "BURN";
      world.ship.fuel = { current: 30, capacity: 30 };
      const app = await startApp();
      await seedContract(30);
      await confirm(app);

      await until(app, async () => isIdle(await row()));
      await tick(app, 10);

      expect(sent("purchase")).toHaveLength(0);
      expect(sent("navigate")).toHaveLength(0);
      expect((await contractRow()).status).toBe("accepted");
      expect(await endings()).toEqual(["out-of-range"]);
      expect(await events("delivery_out_of_range")).toEqual([expect.objectContaining({ shipSymbol: SHIP, contractId: CONTRACT })]);
    });

    it("in Live, gives such a contract back once and does not take it for the same ship again (meta#490)", async () => {
      world.ship.nav.flightMode = "BURN";
      world.ship.fuel = { current: 30, capacity: 30 };
      const app = await startApp("live");
      await seedContract(30);

      await tick(app, 30);

      expect(sent("purchase")).toHaveLength(0);
      expect(await events("delivery_out_of_range")).toHaveLength(1);
      expect((await contractRow()).status).toBe("accepted");
      expect((await row()).contractId).toBeNull();
    });

    it("holds a given-back contract from that ship for an hour, even once it could fly there (meta#490)", async () => {
      await pool.query("UPDATE knob SET value = 0 WHERE name IN ('mine.taskWeight', 'scout.creditsPerRefresh')");
      world.ship.nav.flightMode = "BURN";
      world.ship.fuel = { current: 30, capacity: 30 };
      const app = await startApp("live");
      await seedContract(30);
      await tick(app, 3);
      expect(await events("delivery_out_of_range")).toHaveLength(1);

      // A CRUISE ship with a full tank of 100 could fly there: now only the hold is in the way.
      world.ship.nav.flightMode = "CRUISE";
      world.ship.fuel = { current: 100, capacity: 100 };
      await tick(app, 5);
      expect((await row()).contractId).toBeNull();

      clock.advance(3_600_000);
      await tick(app, 2);
      expect((await row()).contractId).toBe(CONTRACT);
    });

    it("includes the fulfil on the last delivery", async () => {
      const app = await startApp();
      await seedContract(30);
      await confirm(app);
      await until(app, async () => isIdle(await row()));
      await tick(app, 10);

      expect(sent("purchase")).toHaveLength(1);
      expect(sent("fulfill")).toHaveLength(1);
      expect((await contractRow()).status).toBe("fulfilled");
      expect(await endings()).toEqual(["completed"]);
      const cycles = new Set(posts().map((c) => c.headers["x-work-cycle"]));
      expect(cycles.size).toBe(1);
      expect([...cycles][0]).toBe((await events("cycle_ended"))[0].cycle);
    });

    it("ends with nothing bought when the contract was fulfilled by hand meanwhile", async () => {
      const app = await startApp();
      await seedContract(100, { phase: "CONTRACT_PURCHASE" });
      await confirm(app);
      world.contract.fulfilled = true;
      world.contract.terms.deliver[0].unitsFulfilled = 100;

      await tick(app, 10);

      expect(sent("purchase")).toEqual([]);
      expect(isIdle(await row())).toBe(true);
      expect((await contractRow()).status).toBe("fulfilled");
      expect(await endings()).toEqual(["completed"]);
    });

    it("ends without buying again when nothing is left aboard at the delivery", async () => {
      const app = await startApp();
      await seedContract();
      await confirm(app);
      await until(app, () => sent("purchase").length === 1);
      world.load(world.ship, 0); // sold by hand
      // The hold no longer shows the purchase: the reconcile that settles after it does (meta#606).
      clock.advance(200_000);
      world.reconcile();

      await tick(app, 40);

      expect(sent("purchase")).toHaveLength(1);
      expect(sent("deliver")).toEqual([]);
      expect(await contractRow()).toEqual({ status: "accepted", units_required: 100 });
      expect(await endings()).toEqual(["completed"]);
    });

    it("is one mining run: sold, refuelled, over, and no second one", async () => {
      world.fieldType = "ASTEROID_FIELD";
      const app = await startApp();
      await seedMining();
      await confirm(app);
      await until(app, async () => isIdle(await row()));
      await tick(app, 20);

      expect(sent("extract/survey")).toHaveLength(1);
      expect(sent("sell")).toHaveLength(1);
      expect(sent("refuel").length).toBeGreaterThan(0);
      expect(await endings()).toEqual(["completed"]);
      expect(new Set(posts().map((c) => c.headers["x-work-kind"]))).toEqual(new Set(["mining"]));
      expect(new Set(posts().map((c) => c.headers["x-work-cycle"])).size).toBe(1);
    });

    it("is one scout read, refuel stop included", async () => {
      const app = await startApp();
      world.ship.fuel.current = 5;
      await tasks().save(startScoutTask(await tasks().getOrCreate(SHIP), DEST));
      await confirm(app);
      await until(app, async () => isIdle(await row()));
      await tick(app, 10);

      expect(sent("refuel").length).toBeGreaterThan(0);
      expect(sent("navigate")).toHaveLength(1);
      expect(await endings()).toEqual(["completed"]);
    });
  });

  describe("a failed cycle-end save", () => {
    it("after a fulfil does not leave the ship fulfilling for good", async () => {
      let broken = false;
      const app = await newApp(makeFlakyPool(pool, (sql) => broken && sql.includes("confirmed_cycle = NULL")));
      await arm(app);
      world.ship.nav.status = "DOCKED";
      world.ship.nav.waypointSymbol = DEST;
      await seedContract(100, { phase: "CONTRACT_FULFILL", unitsDelivered: 100 });
      await confirm(app);
      broken = true;
      await tick(app);
      expect(sent("fulfill")).toHaveLength(1);
      expect((await contractRow()).status).toBe("assigned");
      world.refused.set("fulfill", 400); // the game has fulfilled it already

      await tick(app, 30);

      // The one retry the game refuses, which the stored copy explains.
      expect(sent("fulfill")).toHaveLength(2);
      expect(isIdle(await row())).toBe(true);
      expect((await contractRow()).status).toBe("fulfilled");
      expect(await endings()).toEqual(["completed"]);
    });
  });

  describe("at most one purchase", () => {
    it("is not sent again when its answer is lost and the copy stays old", async () => {
      const app = await startApp();
      await seedContract();
      await confirm(app);
      world.lost.add("purchase");

      await tick(app, 20);

      expect(sent("purchase")).toHaveLength(1);
      // The wait for the answer spends no budget (meta#606): only the lost answer itself is counted.
      expect(await row()).toMatchObject({ phase: "CONTRACT_PURCHASE", failureCount: 0, unrelatedFailureCount: 1 });
    });

    it("delivers the goods once the copy shows them", async () => {
      const app = await startApp();
      await seedContract();
      await confirm(app);
      world.lost.add("purchase");
      await until(app, () => sent("purchase").length === 1);
      await tick(app, 3);
      world.load(world.ship, 40); // the reconcile

      await until(app, async () => isIdle(await row()));

      expect(sent("purchase")).toHaveLength(1);
      expect(sent("deliver")).toHaveLength(1);
      expect(await contractRow()).toEqual({ status: "accepted", units_required: 60 });
    });

    it("ends at the limit of the wait, the ship taken and the contract released", async () => {
      const app = await startApp();
      await seedContract();
      await confirm(app);
      world.lost.add("purchase");
      await until(app, () => sent("purchase").length === 1);

      clock.advance(30 * 60_000);
      await tick(app);

      expect(isIdle(await row())).toBe(true);
      expect(sent("purchase")).toHaveLength(1);
      expect(await contractRow()).toEqual({ status: "accepted", units_required: 100 });
      expect(await endings()).toEqual(["taken"]);
    });

    it("retries an answer that proves nothing was bought, and ends failed at the limit with no new call", async () => {
      const app = await startApp();
      await seedContract();
      await confirm(app);
      world.refused.set("purchase", 400);

      await until(app, async () => isIdle(await row()));
      await tick(app, 20);

      expect(sent("purchase")).toHaveLength(3);
      expect(await contractRow()).toEqual({ status: "accepted", units_required: 100 });
      expect(await endings()).toEqual(["failed"]);
    });

    it("leaves a task Live left after a lost answer unbought once it is confirmed", async () => {
      const app = await startApp("live");
      await seedContract();
      world.lost.add("purchase");
      await until(app, () => sent("purchase").length === 1);
      await arm(app);
      await confirm(app);

      await tick(app, 10);

      expect(sent("purchase")).toHaveLength(1);
    });

    it("buys once more only after a reconcile shows nothing was bought", async () => {
      const app = await startApp();
      await seedContract();
      await confirm(app);
      world.lost.add("purchase");
      await until(app, () => sent("purchase").length === 1);
      world.lost.delete("purchase");
      await tick(app, 10);
      expect(sent("purchase")).toHaveLength(1);

      clock.advance(200_000);
      world.reconcile();
      await until(app, () => sent("purchase").length === 2);
    });

    /** The mark write hangs on the ship's row until `meanwhile` is done. */
    const markHangs = async (app: Express, meanwhile: (locker: PoolClient) => Promise<unknown>) => {
      const locker = await pool.connect();
      try {
        await locker.query("BEGIN");
        await locker.query("SELECT 1 FROM ship_task WHERE ship_symbol = $1 FOR UPDATE", [SHIP]);
        const ticking = tick(app);
        const waiting = "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'";
        while ((await pool.query(waiting)).rowCount === 0) await new Promise((r) => setImmediate(r));
        await meanwhile(locker);
        await locker.query("COMMIT");
        await ticking;
      } finally {
        locker.release();
      }
    };
    const status = async (app: Express) => ((await request(app).get(`${BASE}/status`)).body as { status: string }).status;
    /** A confirmed cycle whose next step is the purchase, the ship already docked. */
    const atPurchase = async (db: Pool = pool) => {
      const app = await newApp(db);
      await arm(app, "shadow");
      world.ship.nav.status = "DOCKED";
      await seedContract(100, { phase: "CONTRACT_PURCHASE", cycleId: "c-1" });
      await confirm(app);
      return app;
    };

    it.each(["abort", "pause"])("sends nothing when %s lands while the mark is being written, and buys once confirmed or armed again", async (stop) => {
      const app = await atPurchase();
      let stopping: Promise<unknown> = Promise.resolve();

      await markHangs(app, async () => {
        stopping = post(app, stop).then((r) => r);
        while ((await status(app)) === "armed") await new Promise((r) => setImmediate(r));
      });
      await stopping;

      expect(sent("purchase")).toEqual([]);
      expect((await pool.query("SELECT bought_cycle FROM ship_task")).rows).toEqual([{ bought_cycle: null }]);
      expect(await row()).toMatchObject({ phase: "CONTRACT_PURCHASE", failureCount: 0, unrelatedFailureCount: 0 });
      await arm(app);
      if (stop === "abort") await confirm(app);
      await tick(app);
      expect(sent("purchase")).toHaveLength(1);
    });

    it("sends nothing when the ship is taken while the mark is being written", async () => {
      // The take is committed as the step's last write before the send goes out, the note beside the mark: a check made
      // any earlier cannot see it. Held on the row's lock instead, the take raced the send or every early read saw it (meta#468).
      let taken = false;
      const taking = new Proxy(pool, {
        get(target, prop, receiver) {
          if (prop !== "query") return Reflect.get(target, prop, receiver) as unknown;
          return async (sql: string, params?: unknown[]) => {
            if (!taken && sql.includes("SET trade_note = $2")) {
              taken = true;
              await new ShipTaskRepo(target, clock).takeManualControl(SHIP);
            }
            return target.query(sql, params);
          };
        },
      });
      const app = await atPurchase(taking);

      await tick(app);

      expect(taken).toBe(true);
      expect(sent("purchase")).toEqual([]);
      await post(app, `ships/${SHIP}/manual`);
      expect(sent("purchase")).toEqual([]);
      expect(isIdle(await row())).toBe(true);
    });

    it("sends no purchase and counts nothing against the target when the mark cannot be written", async () => {
      const app = await newApp(makeFlakyPool(pool, (sql) => sql.includes("SET bought_cycle = $2")));
      await arm(app);
      await seedContract(100, { phase: "CONTRACT_PURCHASE" });
      await confirm(app);

      await tick(app);

      expect(sent("purchase")).toEqual([]);
      expect(await row()).toMatchObject({ failureCount: 0, unrelatedFailureCount: 0 });
      expect((await events("mining_tick_error")).length).toBeGreaterThan(0);
      await tick(app); // the write works again: nothing was marked
      expect(sent("purchase")).toHaveLength(1);
    });
  });

  describe("pause, abort, Live and take", () => {
    it("finishes the step under way on a pause, starts nothing, and goes on once shadow is armed again", async () => {
      const app = await startApp();
      await seedContract();
      await confirm(app);
      const { release, ticking } = await heldAt(app, "purchase");
      const pausing = post(app, "pause").then((r) => r); // answers once the step in flight is saved
      while (((await request(app).get(`${BASE}/status`)).body as { status: string }).status !== "paused") await new Promise((r) => setImmediate(r));
      release();
      await pausing;
      await ticking;
      const before = posts().length;

      await tick(app, 10);

      expect(posts()).toHaveLength(before);
      expect((await row()).phase).toBe("CONTRACT_TRAVEL_TO_DESTINATION");
      expect(await taskRead(app)).toMatchObject({ confirmedCycle: "running", pauseState: "waiting" });
      expect((await handControl(app)).allowed).toBe(false);
      await arm(app);
      await until(app, async () => isIdle(await row()));
      expect(await endings()).toEqual(["completed"]);
    });

    it("reads finishing while a paused cycle still has a wait to resolve", async () => {
      const app = await startApp();
      await seedContract();
      await confirm(app);
      await until(app, async () => (await row()).waitingUntil !== null);
      await post(app, "pause");
      expect((await taskRead(app)).pauseState).toBe("finishing");
    });

    it("sends nothing after an abort, discards the step under way, and is interrupted", async () => {
      const app = await startApp();
      await seedContract();
      await confirm(app);
      const stamp = await stampOf(app);
      const { release, ticking } = await heldAt(app, "purchase");
      const aborting = post(app, "abort").then((r) => r);
      while (((await request(app).get(`${BASE}/status`)).body as { status: string }).status !== "aborted") await new Promise((r) => setImmediate(r));
      release();
      await aborting;
      await ticking;
      const before = posts().length;
      await arm(app);
      await tick(app, 10);

      expect(posts()).toHaveLength(before);
      expect((await row()).phase).toBe("CONTRACT_PURCHASE");
      expect((await taskRead(app)).confirmedCycle).toBe("interrupted");
      expect((await handControl(app)).allowed).toBe(true);
      expect(await endings()).toEqual([]);
      expect(await stampOf(app)).not.toBe(stamp);
    });

    it("hands the task to Live with the result under way kept", async () => {
      const app = await startApp();
      await seedContract();
      await confirm(app);
      const { release, ticking } = await heldAt(app, "purchase");
      await arm(app, "live");
      release();
      await ticking;

      expect((await row()).phase).toBe("CONTRACT_TRAVEL_TO_DESTINATION");
      expect(await endings()).toEqual(["taken-over-by-live"]);
      await until(app, () => sent("purchase").length === 2); // Live goes on to the next load
    });

    it("ends an interrupted cycle on arming Live too, and leaves nothing running for shadow", async () => {
      let app = await startApp();
      await seedContract();
      await confirm(app);
      app = await restart(app);
      await arm(app, "live");
      await arm(app);

      await tick(app, 5);

      expect(posts()).toEqual([]);
      expect(await endings()).toEqual(["taken-over-by-live"]);
    });

    it("leaves nothing running for shadow after arming Live, without a restart", async () => {
      const app = await startApp();
      await seedContract();
      await confirm(app);
      await arm(app, "live");
      await arm(app);

      await tick(app, 10);

      expect(posts()).toEqual([]);
    });

    it("is over when the operator takes the ship, the contract released", async () => {
      const app = await startApp();
      await seedContract();
      await confirm(app);
      await until(app, () => sent("purchase").length === 1);

      expect((await post(app, `ships/${SHIP}/manual`)).status).toBe(200);
      const before = posts().length;
      await tick(app, 10);

      expect(posts()).toHaveLength(before);
      expect(isIdle(await row())).toBe(true);
      expect(await contractRow()).toEqual({ status: "accepted", units_required: 100 });
      expect(await endings()).toEqual(["taken"]);
    });

    it("drops the task of a manual ship in shadow only when it holds a confirmed cycle", async () => {
      world.addShip(OTHER);
      const app = await startApp();
      await seedContract();
      await seedMining(OTHER);
      await confirm(app);
      await pool.query("UPDATE ship_task SET manual = true"); // a take whose drop failed

      await tick(app);

      expect(isIdle(await row())).toBe(true);
      expect(isIdle(await row(OTHER))).toBe(false);
      expect(await endings()).toEqual(["taken"]);
    });

    it("is taken by the autopilot after five denied in a row", async () => {
      await pool.query("UPDATE knob SET value = 20 WHERE name = 'mine.failureRetryLimit'");
      const app = await startApp();
      await seedContract();
      await confirm(app);
      world.refused.set("purchase", 403);

      await until(app, async () => (await row()).manual);
      await tick(app, 10);

      expect(sent("purchase")).toHaveLength(5);
      expect(await endings()).toEqual(["taken"]);
    });

    it("ends as for a live ship when the ship is gone, and only then in shadow", async () => {
      world.addShip(OTHER);
      world.addShip(BUYER);
      const app = await startApp();
      await seedContract();
      await seedMining(OTHER);
      await confirm(app);
      world.ships.delete(SHIP);
      world.ships.delete(OTHER);

      await tick(app);

      expect(isIdle(await row())).toBe(true);
      expect(isIdle(await row(OTHER))).toBe(false);
      expect(await contractRow()).toEqual({ status: "accepted", units_required: 100 });
      expect(await endings()).toEqual(["ship-gone"]);
    });
  });

  describe("what the reads show", () => {
    it("refuses hand actions while it runs and allows them once it is over", async () => {
      const app = await startApp();
      await seedContract();
      expect((await handControl(app)).allowed).toBe(true);
      await confirm(app);
      const refused = await handControl(app);
      expect(refused).toMatchObject({ allowed: false, reason: `On autopilot (armed, shadow). Take manual control of ${SHIP} first.` });
      await until(app, async () => isIdle(await row()));
      expect((await handControl(app)).allowed).toBe(true);
    });

    it("gives a stamp that changes with each start, interruption and end, and survives a restart", async () => {
      let app = await startApp();
      await seedContract();
      expect(await stampOf(app)).toBe("0");
      await confirm(app);
      expect(await stampOf(app)).toBe("1r");
      app = await restart(app);
      expect(await stampOf(app)).toBe("1");
      await confirm(app);
      expect(await stampOf(app)).toBe("2r");
      await until(app, async () => isIdle(await row()));
      expect(await stampOf(app)).toBe("3");
    });

    it("reads a task Live left as interrupted in shadow and as none in Live", async () => {
      const app = await startApp();
      await seedContract();
      expect((await taskRead(app)).confirmedCycle).toBe("interrupted");
      await arm(app, "live");
      expect((await taskRead(app)).confirmedCycle).toBe("none");
    });
  });
});
