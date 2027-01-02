/**
 * @file meta#515: a siphoning task flies, fills, sells and refuels like a mining one, without a survey. Nothing starts
 * one yet, so the tests write its row. Real scheduler ticks, routes and Postgres against the stub game.
 */

import type { Express } from "express";
import type { Pool } from "pg";
import request from "supertest";
import { createPool, migrate } from "../db";
import { EventLog } from "../eventLog";
import { ObservationRepo } from "../observations";
import { autopilotRestored } from "../server";
import { ShipTaskRepo, type ShipTask } from "../shipTaskRepo";
import { startSiphonTask } from "../siphonTask";
import { forceFleetTick, stopBackgroundSchedulers } from "../testSupport/appHooks";
import { bearer } from "../testSupport/authTokens";
import { createTestApp } from "../testSupport/createTestApp";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Stub } from "../testSupport/stubServers";
import { BELT, GIANT, MARKET, SHIP, T0, World } from "../testSupport/world";

const BASE = "/api/automation/v1/autopilot";
const OTHER = "X1-TEST-MARKET-2";

describe("siphoning gas (meta#515)", () => {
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
    world.gasGiant = true;
    world.markets[0].goods = ["LIQUID_HYDROGEN"];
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
    await request(app).post(`${BASE}/arm`).set("Authorization", bearer()).send({ mode: "live" });
    return app;
  };
  const tasks = () => new ShipTaskRepo(pool, clock);
  const row = async (): Promise<ShipTask> => {
    const task = await tasks().get(SHIP);
    if (task === null) throw new Error("no row");
    return task;
  };
  const events = async (type: string) =>
    (await pool.query<{ detail: Record<string, unknown> }>("SELECT detail FROM event_log WHERE type = $1 ORDER BY id", [type])).rows.map((r) => r.detail);
  const posts = (action: string) => stub.calls.filter((c) => c.method === "POST" && c.url.endsWith(`/${action}`));
  const gameCalls = () => stub.calls.filter((c) => c.method === "POST" && c.url.startsWith("/ships/"));
  const seed = async (fields: Partial<ShipTask> = {}) => {
    await tasks().save({ ...startSiphonTask(await tasks().getOrCreate(SHIP), GIANT), ...fields });
  };
  /** One tick, with at most one game call for the ship (meta#515). */
  const tick = async (app: Express) => {
    const before = gameCalls().length;
    await forceFleetTick(app);
    expect(gameCalls().length - before).toBeLessThanOrEqual(1);
    clock.advance(5000);
  };
  const until = async (app: Express, done: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 100; i++) {
      if (await done()) return;
      await tick(app);
      if (i % 20 === 19) {
        clock.advance(200_000);
        world.reconcile();
      }
    }
    throw new Error("never done");
  };
  const cycleDone = async () => (await events("siphon_cycle_complete")).length > 0;

  it("flies to the gas giant, fills the hold without a survey, sells and reports the cycle", async () => {
    world.siphonYields.push({ symbol: "LIQUID_HYDROGEN", units: 15 });
    const app = await newApp();
    await seed();

    await until(app, cycleDone);

    expect(posts("siphon")).toHaveLength(2);
    expect(posts("survey")).toHaveLength(0);
    expect(world.unitsSold).toBe(40);
    expect(world.ship.cargo.units).toBe(0);
    expect(await events("siphon_extract")).toEqual([
      { shipSymbol: SHIP, tradeSymbol: "LIQUID_HYDROGEN", units: 15 },
      { shipSymbol: SHIP, tradeSymbol: "LIQUID_HYDROGEN", units: 25 },
    ]);
    const [done] = await events("siphon_cycle_complete");
    expect(done).toMatchObject({ asteroidWaypoint: GIANT, revenue: 2000, unitsExtracted: 40 });
    expect(await row()).toMatchObject({ asteroidWaypoint: null, tradeSymbol: null });
    // Every action carries the route: gas giant to market, and the cycle is reported once.
    const sale = posts("sell")[0];
    expect(sale.headers["x-work-kind"]).toBe("siphon");
    expect(sale.headers["x-work-from"]).toBe(GIANT);
    expect(sale.headers["x-work-to"]).toBe(MARKET);
    expect(sale.headers["x-work-good"]).toBeUndefined();
    expect(stub.calls.filter((c) => c.url === "/earnings/cycles")).toHaveLength(1);
    const mining = await pool.query("SELECT work_kind, asteroid_waypoint FROM mining_observation");
    expect(mining.rows).toEqual([{ work_kind: "siphon", asteroid_waypoint: GIANT }]);
  });

  it("leaves the mining average alone", async () => {
    const app = await newApp();
    await seed();
    await until(app, cycleDone);

    const repo = new ObservationRepo(pool, clock);
    expect(await repo.recentMining(new Date(0))).toEqual([]);
  });

  it("orbits first when docked at the gas giant, and waits out the cooldown", async () => {
    world.ship.nav.waypointSymbol = GIANT;
    world.siphonYields.push({ symbol: "LIQUID_HYDROGEN", units: 5 });
    const app = await newApp();
    await seed();

    await tick(app);
    expect(posts("orbit")).toHaveLength(1);
    expect(await events("siphon_orbit")).toHaveLength(1);
    await until(app, () => posts("siphon").length === 1);
    world.ship.cooldown.expiration = new Date(clock.now().getTime() + 60_000).toISOString() as never;
    await tick(app);
    await tick(app);
    expect(posts("siphon")).toHaveLength(1);
    await until(app, cycleDone);
    expect(posts("siphon")).toHaveLength(2);
  });

  it("sells each gas where it is bought", async () => {
    world.markets.push({ symbol: OTHER, x: 20, price: 10, rise: 0, stored: 10, readAt: T0.toISOString(), goods: ["HYDROCARBON"] });
    world.siphonYields.push({ symbol: "LIQUID_HYDROGEN", units: 10 }, { symbol: "HYDROCARBON", units: 30 });
    const app = await newApp();
    await seed();

    await until(app, cycleDone);

    expect((await events("siphon_sell")).map((d) => [d.tradeSymbol, d.units])).toEqual([
      ["LIQUID_HYDROGEN", 10],
      ["HYDROCARBON", 30],
    ]);
    expect(world.ship.cargo.units).toBe(0);
  });

  it("does not sell twice when the answer of a sale is lost (meta#606)", async () => {
    world.faults.push({ action: "sell", nth: 1, carried: true, late: true });
    const app = await newApp();
    await seed();

    await until(app, cycleDone);

    expect(posts("sell")).toHaveLength(1);
    expect(world.unitsSold).toBe(40);
  });

  /** Where the ship stands when the operator steps in, by the phase it is in. */
  const PHASES = ["SIPHON_TRAVEL", "SIPHON_EXTRACT", "SIPHON_TRAVEL_TO_MARKET", "SIPHON_SELL"] as const;
  const inPhase = async (app: Express, phase: ShipTask["phase"]) => {
    world.siphonYields.push({ symbol: "LIQUID_HYDROGEN", units: 5 });
    await seed();
    await until(app, async () => (await row()).phase === phase);
  };

  it.each(PHASES)("sends nothing more after Pause, Abort or a manual take in %s", async (phase) => {
    for (const stop of ["pause", "abort", `ships/${SHIP}/manual`]) {
      await pool.query("DELETE FROM ship_task");
      const app = await newApp();
      await inPhase(app, phase);
      expect((await request(app).post(`${BASE}/${stop}`).set("Authorization", bearer())).status).toBe(200);
      // A recorded wait may still resolve under Pause, without a game call.
      const before = gameCalls().length;
      // An abort stops the loop itself: there is no tick left to force.
      if (stop !== "abort") for (let i = 0; i < 4; i++) await tick(app);
      expect(gameCalls()).toHaveLength(before);
      await request(app).post(`${BASE}/abort`).set("Authorization", bearer());
      await stopBackgroundSchedulers(app);
      apps = apps.filter((a) => a !== app);
      world.ship.cargo.units = 0;
      world.ship.cargo.inventory = [];
      world.ship.nav.waypointSymbol = MARKET;
      world.ship.nav.status = "DOCKED";
    }
  });

  it("sells the gas aboard after the second refused siphon in a row (meta#532)", async () => {
    world.refused.set("siphon", 400);
    world.ship.nav.waypointSymbol = GIANT;
    world.ship.nav.status = "IN_ORBIT";
    world.ship.cargo.units = 10;
    world.ship.cargo.inventory = [{ symbol: "LIQUID_HYDROGEN", units: 10 }];
    const app = await newApp();
    await seed({ phase: "SIPHON_EXTRACT", tradeSymbol: "LIQUID_HYDROGEN" });

    await until(app, cycleDone);

    expect(posts("siphon")).toHaveLength(2);
    expect(await events("siphon_extract_refused")).toHaveLength(1);
    expect(world.unitsSold).toBe(10);
  });

  it("waits, and says so once, while no market buys the gas", async () => {
    world.markets[0].goods = ["IRON_ORE"];
    const app = await newApp();
    await seed();

    for (let i = 0; i < 20; i++) await tick(app);

    expect(await row()).toMatchObject({ phase: "SIPHON_TRAVEL_TO_MARKET", marketWaypoint: null, failureCount: 0 });
    expect(await events("siphon_no_market_found")).toHaveLength(1);
    expect(posts("sell")).toHaveLength(0);
  });

  it("orbits before it siphons when docked at the gas giant mid-cycle", async () => {
    world.ship.nav.waypointSymbol = GIANT;
    const app = await newApp();
    await seed({ phase: "SIPHON_EXTRACT" });

    await tick(app);

    expect(posts("orbit")).toHaveLength(1);
    expect(posts("siphon")).toHaveLength(0);
  });

  it("marks the gas aboard as not yet sold", async () => {
    world.siphonYields.push({ symbol: "LIQUID_HYDROGEN", units: 5 });
    const app = await newApp();
    await seed();

    await until(app, () => posts("siphon").length === 1);

    expect(await row()).toMatchObject({ tradeSymbol: "LIQUID_HYDROGEN", cycleUnitsExtracted: 5 });
  });

  it("never gives the target up with gas aboard, however often the sale is refused", async () => {
    world.refused.set("sell", 400);
    const app = await newApp();
    await seed();

    for (let i = 0; i < 30; i++) await tick(app);

    expect(posts("sell").length).toBeGreaterThan(5);
    expect(await events("mining_task_failed")).toHaveLength(0);
    expect(await row()).toMatchObject({ taskKind: "siphon", asteroidWaypoint: GIANT });
  });

  it("waits, and says so once, at a docked market without prices (meta#532)", async () => {
    world.unpriced = true;
    world.load(world.ship, 40);
    const app = await newApp();
    await seed({ phase: "SIPHON_SELL", tradeSymbol: "IRON_ORE", marketWaypoint: MARKET });

    for (let i = 0; i < 10; i++) await tick(app);

    expect(await events("siphon_no_market_found")).toHaveLength(1);
  });

  it("flies on from a stop on the way to the market (meta#457)", async () => {
    world.ship.nav.waypointSymbol = GIANT;
    world.ship.nav.route = { arrival: T0.toISOString() };
    const app = await newApp();
    await seed({ phase: "SIPHON_TRAVEL_TO_MARKET", marketWaypoint: MARKET, waitingUntil: T0 });

    await tick(app);

    expect(await events("siphon_wait_resolved")).toEqual([{ shipSymbol: SHIP, from: "SIPHON_TRAVEL_TO_MARKET", to: "SIPHON_TRAVEL_TO_MARKET" }]);
  });

  it("counts a siphon sale as money coming in (meta#43)", async () => {
    const app = await newApp();
    await seed();
    await until(app, cycleDone);

    const earned = await new EventLog(pool, clock).earningsBetween(T0, clock.now());
    expect(earned.count).toBe((await events("siphon_sell")).length);
    expect(earned.count).toBeGreaterThan(0);
  });

  it("is no dock time of a scout or contract", async () => {
    await new ObservationRepo(pool, clock).recordDwell({ shipSymbol: SHIP, taskKind: "siphon", taskHours: 5, travelDistance: 0 });

    expect((await pool.query("SELECT 1 FROM dwell_observation")).rowCount).toBe(0);
  });

  it("is never started by the planner", async () => {
    Object.assign(world.ship, { mounts: [{ symbol: "MOUNT_GAS_SIPHON_I" }] });
    const app = await newApp();
    for (let i = 0; i < 10; i++) await tick(app);

    expect(posts("siphon")).toHaveLength(0);
    expect((await pool.query("SELECT 1 FROM event_log WHERE type LIKE 'siphon\\_%'")).rowCount).toBe(0);
    expect(await tasks().get(SHIP)).not.toMatchObject({ taskKind: "siphon" });
  });

  it("counts as earning work for the stalled-earnings alarm (meta#589)", async () => {
    await seed();
    await pool.query("UPDATE ship_task SET construction_site = $1 WHERE ship_symbol = $2", [BELT, SHIP]);
    await tasks().save({ ...(await tasks().getOrCreate("BUILDER-2")), taskKind: "construction", asteroidWaypoint: BELT });
    await pool.query("UPDATE ship_task SET construction_site = $1 WHERE ship_symbol = 'BUILDER-2'", [BELT]);

    expect(await tasks().onSiteAndNoneEarning(T0)).toBe(false);
  });
});
