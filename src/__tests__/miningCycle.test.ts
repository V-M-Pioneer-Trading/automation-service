/**
 * @file A whole mining cycle on the scheduler, tick by tick: what it logs, where the row stands and what it sends the
 * game (meta#448). Through a restart before every tick (rows in flight at a deploy), pause, abort, take and a confirmed
 * cycle in Shadow.
 */

import type { Express } from "express";
import type { Pool } from "pg";
import request from "supertest";
import { startConfirmedCycle, type ConfirmedCycles } from "../confirmedCycles";
import { createPool, migrate } from "../db";
import { startMiningTask } from "../miningTask";
import { ShipTaskRepo, type ShipTask } from "../shipTaskRepo";
import { forceFleetTick, stopBackgroundSchedulers } from "../testSupport/appHooks";
import { bearer } from "../testSupport/authTokens";
import { createTestApp } from "../testSupport/createTestApp";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Stub } from "../testSupport/stubServers";
import { withTransaction } from "../transaction";
import { BELT, SHIP, T0, World } from "../testSupport/world";

const BASE = "/api/automation/v1/autopilot";

/** Each tick of one cycle: the event it logged, then the phase the row is left in. */
const CYCLE = [
  "mining_orbit TRAVEL_TO_ASTEROID",
  "mining_navigate TRAVEL_TO_ASTEROID",
  "mining_wait_resolved SURVEY",
  "mining_survey SURVEY",
  "mining_wait_resolved EXTRACT",
  "mining_extract EXTRACT",
  "mining_wait_resolved EXTRACT",
  "mining_cargo_full TRAVEL_TO_MARKET",
  "mining_market_selected TRAVEL_TO_MARKET",
  "mining_navigate TRAVEL_TO_MARKET",
  "mining_wait_resolved SELL",
  "mining_dock SELL",
  "mining_sell SELL",
  "mining_refuel SELL",
  "mining_cycle_complete idle",
];
const POSTS = ["orbit", "navigate", "survey", "extract/survey", "navigate", "dock", "sell", "refuel"];

describe("a whole mining cycle (meta#448)", () => {
  let pool: Pool;
  let clock: FakeClock;
  let world: World;
  let stub: Stub;
  let app: Express;

  const startApp = () =>
    createTestApp(pool, clock, {
      agentServiceUrl: stub.url,
      fleetServiceUrl: stub.url,
      navigationServiceUrl: stub.url,
      marketServiceUrl: stub.url,
      schedulerIntervalMs: 100_000,
      replanIntervalMs: 100_000_000,
    });
  const post = (path: string, body?: object) => request(app).post(`${BASE}/${path}`).set("Authorization", bearer()).send(body);
  const arm = () => post("arm", { mode: "live" });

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
    app = startApp();
  });
  afterEach(async () => {
    await post("abort");
    await stopBackgroundSchedulers(app);
    await stub.close();
  });

  const tasks = () => new ShipTaskRepo(pool, clock);
  const row = async (): Promise<ShipTask> => {
    const task = await tasks().get(SHIP);
    if (task === null) throw new Error("no row");
    return task;
  };
  const seed = async () => {
    await tasks().save(startMiningTask(await tasks().getOrCreate(SHIP), BELT));
  };
  const posts = () =>
    stub.calls
      .filter((c) => c.method === "POST" && c.url.startsWith(`/ships/${SHIP}/`))
      .map((c) => c.url.slice(`/ships/${SHIP}/`.length));
  const logged = async () =>
    (
      await pool.query<{ type: string }>(
        "SELECT type FROM event_log WHERE type LIKE 'mining\\_%' AND type <> 'mining_observation' ORDER BY id"
      )
    ).rows.map((r) => r.type);

  /** One tick, past any wait, and what it left: null when it logged nothing. */
  const step = async (): Promise<string | null> => {
    clock.advance(2_000);
    const before = (await logged()).length;
    await forceFleetTick(app);
    const after = await logged();
    expect(after.length - before).toBeLessThanOrEqual(1);
    if (after.length === before) return null;
    const task = await row();
    return `${after[before]} ${task.asteroidWaypoint === null ? "idle" : task.phase}`;
  };
  const steps = async (count: number, before: () => Promise<unknown> = () => Promise.resolve()) => {
    const seen: (string | null)[] = [];
    for (let i = 0; i < count; i++) {
      await before();
      seen.push(await step());
    }
    return seen;
  };

  it("goes through every step, one game call a tick at most", async () => {
    await arm();
    await seed();
    let sent = 0;
    const seen = await steps(CYCLE.length, () => {
      expect(posts().length - sent).toBeLessThanOrEqual(1);
      sent = posts().length;
      return Promise.resolve();
    });

    expect(seen).toEqual(CYCLE);
    expect(posts()).toEqual(POSTS);
    const observed = await pool.query("SELECT asteroid_waypoint, revenue::int, units_extracted::int FROM mining_observation");
    expect(observed.rows).toEqual([{ asteroid_waypoint: BELT, revenue: 2000, units_extracted: 40 }]);
  });

  it("goes on from the stored row after a restart before every tick", async () => {
    await arm();
    await seed();
    const seen = await steps(CYCLE.length, async () => {
      await post("abort"); // lets the dispatch lock go, as a stopped process does
      await stopBackgroundSchedulers(app);
      app = startApp();
      await arm();
    });

    expect(seen).toEqual(CYCLE);
    expect(posts()).toEqual(POSTS);
  });

  it("finishes the wait on pause, starts nothing, and goes on after a re-arm", async () => {
    await arm();
    await seed();
    await steps(2);
    await post("pause");

    expect(await steps(3)).toEqual([CYCLE[2], null, null]);
    expect(posts()).toEqual(POSTS.slice(0, 2));
    await arm();
    expect(await steps(CYCLE.length - 3)).toEqual(CYCLE.slice(3));
  });

  it("leaves the row as it is on abort", async () => {
    await arm();
    await seed();
    await steps(6);
    const before = await row();
    await post("abort");

    expect(await row()).toEqual(before);
    await arm();
    expect(await steps(CYCLE.length - 6)).toEqual(CYCLE.slice(6));
  });

  it("drops the task when the operator takes the ship", async () => {
    await arm();
    await seed();
    await steps(6);
    await post(`ships/${SHIP}/manual`);

    expect(await row()).toMatchObject({ asteroidWaypoint: null, tradeSymbol: null, survey: null, manual: true });
    expect(await steps(3)).toEqual([null, null, null]);
    expect(posts()).toEqual(POSTS.slice(0, 4));
  });

  it("is the same steps as a confirmed cycle in Shadow, and ends there", async () => {
    await post("arm", { mode: "shadow" });
    await seed();
    const cycle = await withTransaction(pool, (client) =>
      startConfirmedCycle(client, clock, SHIP, { actor: "user_op", continued: false })
    );
    (app.locals.confirmedCycles as ConfirmedCycles).start(SHIP, cycle);

    expect(await steps(CYCLE.length)).toEqual(CYCLE);
    await steps(5);
    expect(posts()).toEqual(POSTS);
  });
});
