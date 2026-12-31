/**
 * @file meta#601: a contract that expired or is gone with its goods aboard ends after one refused delivery. Real
 * scheduler ticks over real Postgres against `testSupport/world.ts`.
 */

import type { Express } from "express";
import type { Pool } from "pg";
import request from "supertest";
import { ContractRepo } from "../contractRepo";
import { startContractTask } from "../contractTask";
import { createPool, migrate } from "../db";
import { autopilotRestored } from "../server";
import { ShipTaskRepo, type ShipTask } from "../shipTaskRepo";
import { forceFleetTick, stopBackgroundSchedulers } from "../testSupport/appHooks";
import { bearer } from "../testSupport/authTokens";
import { createTestApp } from "../testSupport/createTestApp";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Stub } from "../testSupport/stubServers";
import { CONTRACT, DEST, MARKET, SHIP, T0, World } from "../testSupport/world";

const BASE = "/api/automation/v1";
/** Past before the ship has docked at the delivery point. */
const SOON = new Date(T0.getTime() + 1).toISOString();

describe("a contract that can no longer be delivered (meta#601)", () => {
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
    world.fieldType = "ASTEROID";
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
    await request(app).post(`${BASE}/autopilot/arm`).set("Authorization", bearer()).send({ mode: "live" });
  });
  afterEach(async () => {
    await request(app).post(`${BASE}/autopilot/abort`).set("Authorization", bearer());
    await stopBackgroundSchedulers(app);
    await stub.close();
  });

  const tick = async (times = 1) => {
    for (let i = 0; i < times; i++) {
      await forceFleetTick(app);
      clock.advance(5000);
    }
  };
  const sent = (action: string) => stub.calls.filter((c) => c.method === "POST" && c.url.endsWith(`/${action}`));
  const tasks = () => new ShipTaskRepo(pool, clock);
  const row = async (): Promise<ShipTask> => {
    const task = await tasks().get(SHIP);
    if (task === null) throw new Error("no row");
    return task;
  };
  const events = async (type: string) =>
    (await pool.query("SELECT detail FROM event_log WHERE type = $1 ORDER BY id", [type])).rows.map((r) => (r as { detail: Record<string, unknown> }).detail);
  const ended = () => events("contract_ended_undelivered");

  /** A contract ship with its 40 units aboard, about to take them to the delivery point. */
  const seed = async (fields: Partial<ShipTask> = {}, aboard = 40) => {
    world.contract.terms.deliver[0].unitsRequired = 40;
    const contracts = new ContractRepo(pool, clock);
    await contracts.record({
      contractId: CONTRACT,
      tradeSymbol: "IRON_ORE",
      destinationWaypoint: DEST,
      unitsRequired: 40,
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
    await tasks().save({ ...startContractTask(await tasks().getOrCreate(SHIP), claimed), phase: "CONTRACT_TRAVEL_TO_DESTINATION", ...fields });
    world.load(world.ship, aboard);
  };

  it("ends after one refused delivery when the deadline passed on the way, and the goods are sold by other work", async () => {
    await seed();
    world.contract.terms.deadline = SOON;

    await tick(720);

    expect(sent("deliver")).toHaveLength(1);
    expect(await ended()).toEqual([
      { shipSymbol: SHIP, contractId: CONTRACT, reason: "deadline-passed", tradeSymbol: "IRON_ORE", unitsAboard: 40 },
    ]);
    expect((await row()).contractId).toBeNull();
    expect(world.unitsSold).toBeGreaterThanOrEqual(40);
    expect(world.unitsBought).toBe(0);
  }, 60_000);

  it("ends a contract missing from the stored copy the same way", async () => {
    await seed();
    world.contract.id = "gone";
    world.contract.fulfilled = true; // what is listed instead offers no work

    await tick(30);

    expect(sent("deliver")).toHaveLength(1);
    expect(await ended()).toMatchObject([{ reason: "missing", unitsAboard: 40 }]);
    expect((await row()).contractId).toBeNull();
  });

  it("ends a contract whose deadline passed before the fulfil, with one refused fulfil", async () => {
    await seed({ phase: "CONTRACT_FULFILL", unitsDelivered: 40 }, 0);
    world.contract.terms.deliver[0].unitsFulfilled = 40;
    world.contract.terms.deadline = SOON;
    clock.advance(1000);

    await tick(30);

    expect(sent("fulfill")).toHaveLength(1);
    expect(await ended()).toMatchObject([{ reason: "deadline-passed", unitsAboard: 0 }]);
  });

  it.each([
    ["partly", 10],
    ["wholly", 40],
  ])("ends an expired contract %s delivered by hand after one refusal", async (_how, byHand) => {
    await seed();
    world.contract.terms.deliver[0].unitsFulfilled = byHand;
    world.contract.terms.deadline = SOON;

    await tick(30);

    expect(sent("deliver").length + sent("fulfill").length).toBe(1);
    expect(await ended()).toHaveLength(1);
  });

  it("is shown in the digest, with its reason", async () => {
    await seed();
    world.contract.terms.deadline = SOON;
    await tick(10);

    const res = await request(app).get(`${BASE}/anomalies/digest`);

    expect((res.body as { events: { type: string }[] }).events.map((e) => e.type)).toContain("contract_ended_undelivered");
  });

  it("retries a refusal of a living contract, whatever the stored copy shows as its progress", async () => {
    await seed();
    world.refused.set("deliver", 400);

    await tick(30);

    expect(sent("deliver").length).toBeGreaterThan(1);
    expect(await ended()).toEqual([]);
  });

  it.each([429, 503, 401, 403])("retries a %i on an expired contract", async (status) => {
    await seed();
    world.contract.terms.deadline = SOON;
    world.refused.set("deliver", status);

    await tick(10);

    expect(sent("deliver").length).toBeGreaterThan(1);
    expect(await ended()).toEqual([]);
  });

  it("retries while the stored contracts cannot be read, and ends it once they can", async () => {
    await seed();
    world.contract.terms.deadline = SOON;
    world.contractsUnread = true;

    await tick(10);
    expect(sent("deliver").length).toBeGreaterThan(1);
    expect(await ended()).toEqual([]);

    world.contractsUnread = false;
    await tick(3);
    expect(await ended()).toHaveLength(1);
  });

  it("settles an open purchase note first, then ends at the refused delivery", async () => {
    await seed({ phase: "CONTRACT_PURCHASE" }, 0);
    world.faults.push({ action: "purchase", carried: true, late: true });
    await tick(5);
    expect(sent("purchase")).toHaveLength(1);
    world.contract.terms.deadline = clock.now().toISOString();
    clock.advance(200_000);
    world.reconcile();

    await tick(60);

    const types = (
      await pool.query<{ type: string }>("SELECT type FROM event_log WHERE type IN ('trade_unclear_settled', 'contract_ended_undelivered') ORDER BY id")
    ).rows.map((r) => r.type);
    expect(types).toEqual(["trade_unclear_settled", "contract_ended_undelivered"]);
    expect(sent("purchase")).toHaveLength(1);
    expect(sent("deliver")).toHaveLength(1);
  });
});
