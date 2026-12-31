/**
 * @file meta#532: what a refused extraction leads to. The real game clients run against a stub that answers as
 * fleet-service does: the game's status and `{"error":{"message":…}}`, never its numeric code.
 */

import type { Express } from "express";
import type { Pool } from "pg";
import request from "supertest";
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
import { BELT, SHIP, T0, World } from "../testSupport/world";

const BASE = "/api/automation/v1/autopilot";

describe("a refused extraction (meta#532)", () => {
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
    app = createTestApp(pool, clock, {
      agentServiceUrl: stub.url,
      fleetServiceUrl: stub.url,
      navigationServiceUrl: stub.url,
      marketServiceUrl: stub.url,
      schedulerIntervalMs: 100_000,
      replanIntervalMs: 100_000_000,
    });
    await request(app).post(`${BASE}/arm`).set("Authorization", bearer()).send({ mode: "live" });
  });
  afterEach(async () => {
    await request(app).post(`${BASE}/abort`).set("Authorization", bearer());
    await stopBackgroundSchedulers(app);
    await stub.close();
  });

  const tasks = () => new ShipTaskRepo(pool, clock);
  const row = async (): Promise<ShipTask> => {
    const task = await tasks().get(SHIP);
    if (task === null) throw new Error("no row");
    return task;
  };
  const events = async (type: string) => (await pool.query("SELECT 1 FROM event_log WHERE type = $1", [type])).rowCount;
  const extractions = () => stub.calls.filter((c) => c.url.endsWith("/extract/survey")).length;
  const tick = async (times = 1) => {
    for (let i = 0; i < times; i++) await forceFleetTick(app);
  };

  /** Extracting at the belt with `units` ore aboard, against a game that refuses with `status`. */
  const extracting = async (units: number, tradeSymbol: string | null, status = 400) => {
    world.ship.nav.waypointSymbol = BELT;
    world.ship.nav.status = "IN_ORBIT";
    world.load(world.ship, units);
    world.refused.set("extract", status);
    await tasks().save({
      ...startMiningTask(await tasks().getOrCreate(SHIP), BELT),
      phase: "EXTRACT",
      tradeSymbol,
      survey: { signature: "S-1", symbol: BELT, deposits: [{ symbol: "IRON_ORE" }], expiration: "2027-01-01T00:00:00Z", size: "SMALL" },
    });
  };

  it("is counted and tried once more, then sells the ore aboard", async () => {
    await extracting(10, "IRON_ORE");
    await tick();
    expect(await row()).toMatchObject({ phase: "EXTRACT", failureCount: 1 });
    await tick();
    expect(await row()).toMatchObject({ phase: "TRAVEL_TO_MARKET", survey: null, marketWaypoint: null, failureCount: 0 });
    expect(extractions()).toBe(2);
    expect(await events("mining_extract_refused")).toBe(1);
  });

  it("drops the mark of ore emptied by hand, and the refusals then end the target", async () => {
    await extracting(0, "IRON_ORE");
    await tick(2);
    expect(await row()).toMatchObject({ phase: "EXTRACT", tradeSymbol: null });
    await tick(3);
    expect(await events("mining_task_failed")).toBe(1);
  });

  it("changes nothing with an empty hold: three refusals end the target", async () => {
    await extracting(0, null);
    await tick(3);
    expect(await events("mining_task_failed")).toBe(1);
    expect(await events("mining_extract_refused")).toBe(0);
  });

  it("never sells on an outage", async () => {
    await extracting(10, "IRON_ORE", 503);
    await tick(5);
    expect(await row()).toMatchObject({ phase: "EXTRACT", tradeSymbol: "IRON_ORE" });
    expect(extractions()).toBe(5);
    expect(await events("mining_extract_refused")).toBe(0);
  });
});
