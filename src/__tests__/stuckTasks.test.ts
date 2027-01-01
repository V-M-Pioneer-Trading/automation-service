/**
 * @file meta#634: tasks that did not end. A refused refuel, and a purchase that is still unclear when the task's last
 * allowed failure falls. Real scheduler ticks over real Postgres against the stub game (`testSupport/world.ts`).
 */

import type { Express } from "express";
import type { Pool } from "pg";
import request from "supertest";
import type { Anomaly } from "../anomaly";
import { anomalyLine } from "../webhookDelivery";
import { ConstructionRepo } from "../construction";
import { startConstructionTask } from "../constructionTask";
import { ContractRepo, type ContractRecord } from "../contractRepo";
import { startContractTask } from "../contractTask";
import { createPool, migrate } from "../db";
import { autopilotRestored } from "../server";
import { ShipTaskRepo, type ShipTask } from "../shipTaskRepo";
import { forceAnomalyTick, forceFleetTick, stopBackgroundSchedulers } from "../testSupport/appHooks";
import { bearer } from "../testSupport/authTokens";
import { createTestApp } from "../testSupport/createTestApp";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Stub } from "../testSupport/stubServers";
import { CONTRACT, DEST, GIANT, MARKET, SHIP, T0, World } from "../testSupport/world";

const BASE = "/api/automation/v1/autopilot";
const SYSTEM = "X1-TEST";

describe("tasks that did not end (meta#634)", () => {
  jest.setTimeout(60_000);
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
    world.volume = 20;
    world.addShip(SHIP);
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
  const events = async (type: string) =>
    (await pool.query<{ detail: Record<string, unknown> }>("SELECT detail FROM event_log WHERE type = $1 ORDER BY id", [type])).rows.map((r) => r.detail);
  const sent = (action: string) => stub.calls.filter((c) => c.method === "POST" && c.url.endsWith(`/${action}`));
  const ticks = async (n: number) => {
    for (let i = 0; i < n; i++) {
      await forceFleetTick(app);
      clock.advance(5000);
    }
  };
  const record: ContractRecord = {
    contractId: CONTRACT,
    tradeSymbol: "IRON_ORE",
    destinationWaypoint: DEST,
    unitsRequired: 100,
    totalPayment: 91_000,
    status: "assigned",
    expectedProfit: 5_000,
    cycleHours: 1,
    travelDistance: 20,
    procurementMarket: MARKET,
    operatorAccepted: false,
  };

  /** The one ship's task of one kind, as it is when it starts towards the seller. */
  const start = {
    contract: async () => {
      world.contract.accepted = true;
      const contracts = new ContractRepo(pool, clock);
      await contracts.record(record);
      await tasks().save(startContractTask(await tasks().getOrCreate(SHIP), record, world.ship as never));
    },
    construction: async () => {
      world.contract.fulfilled = true;
      world.setSite(100);
      await new ConstructionRepo(pool, clock).setShips(SYSTEM, 1, null);
      await tasks().save(startConstructionTask(await tasks().getOrCreate(SHIP), { site: DEST, tradeSymbol: "IRON_ORE", market: MARKET, units: 20, price: 10 }));
    },
  };
  const kinds = [
    { kind: "contract" as const, handedIn: "deliver", buying: "CONTRACT_PURCHASE" as const, carrying: "CONTRACT_TRAVEL_TO_DESTINATION" as const },
    { kind: "construction" as const, handedIn: "construction/supply", buying: "CONSTRUCTION_BUY" as const, carrying: "CONSTRUCTION_TRAVEL_TO_SITE" as const },
  ];
  const refusedRefuel = (fuel: number) => {
    world.ship.cargo.capacity = 20;
    world.ship.fuel.current = fuel;
    world.refused.set("refuel", 400);
  };
  const takenFor = async () => (await events("ship_manual_control_taken")).map((e) => e.reason);

  describe("siphon, which flies by the same travel step", () => {
    const outbound = async (fuel: number) => {
      world.gasGiant = true;
      await tasks().save({ ...(await tasks().getOrCreate(SHIP)), taskKind: "siphon", phase: "SIPHON_TRAVEL", asteroidWaypoint: GIANT });
      refusedRefuel(fuel);
    };

    it("goes to the operator where the fuel covers the leg and not the way back", async () => {
      await outbound(35);
      await ticks(8);
      expect(await takenFor()).toEqual(["refuel_refused"]);
      expect(sent("navigate")).toEqual([]);
    });

    it("goes to the operator where it does not", async () => {
      await outbound(5);
      await ticks(8);
      expect(await takenFor()).toEqual(["refuel_refused"]);
      expect(sent("refuel")).toHaveLength(2);
    });
  });

  describe("a way out that only the refusing market gave", () => {
    const FAR = "X1-TEST-FAR";
    /** A market past the ship that sells no FUEL. */
    const far = (x: number) => {
      world.markets.push({ symbol: FAR, x, price: 10, rise: 0, stored: 10, readAt: T0.toISOString(), noFuel: true });
    };

    it("keeps a scout where it is", async () => {
      world.contract.fulfilled = true;
      far(30);
      await tasks().save({ ...(await tasks().getOrCreate(SHIP)), taskKind: "scout", phase: "SCOUT_TRAVEL", asteroidWaypoint: FAR });
      refusedRefuel(35);
      await ticks(8);
      expect(await takenFor()).toEqual(["refuel_refused"]);
      expect(sent("navigate")).toEqual([]);
    });

    it("keeps an empty contract ship from a seller that cannot reach the delivery point", async () => {
      far(15);
      world.contract.accepted = true;
      const toFar = { ...record, procurementMarket: FAR };
      await new ContractRepo(pool, clock).record(toFar);
      await tasks().save(startContractTask(await tasks().getOrCreate(SHIP), toFar, world.ship as never));
      refusedRefuel(17);
      await ticks(8);
      expect(await takenFor()).toEqual(["refuel_refused"]);
      expect(sent("navigate")).toEqual([]);
    });
  });

  describe("construction at the seller, with the site in reach and no fuel past it", () => {
    const atSeller = async (aboard: number) => {
      await start.construction();
      await tasks().save({ ...(await row()), phase: "CONSTRUCTION_BUY" });
      refusedRefuel(30);
      world.ship.cargo.capacity = 40;
      world.load(world.ship, aboard);
    };

    it("delivers what is aboard and buys nothing", async () => {
      await atSeller(10);
      await ticks(8);
      expect(sent("construction/supply")).toHaveLength(1);
      expect(sent("purchase")).toEqual([]);
      expect(await takenFor()).toEqual([]);
    });

    it("goes to the operator with an empty hold", async () => {
      await atSeller(0);
      await ticks(8);
      expect(await takenFor()).toEqual(["refuel_refused"]);
      expect(sent("purchase")).toEqual([]);
      expect(sent("navigate")).toEqual([]);
    });
  });

  describe.each(kinds)("$kind", ({ kind, handedIn, buying, carrying }) => {
    it("a refused refuel does not stop a ship that can fly its leg", async () => {
      await start[kind]();
      // Fuel past the delivery point: the refusing market counts as none.
      world.markets.push({ symbol: "X1-TEST-FUEL", x: 25, price: 10, rise: 0, stored: 10, readAt: T0.toISOString() });
      refusedRefuel(30);

      for (let i = 0; i < 12 && sent(handedIn).length === 0; i++) await ticks(1);

      expect(sent("refuel").length).toBeGreaterThan(0);
      expect(sent(handedIn).length).toBeGreaterThan(0);
      expect(await takenFor()).toEqual([]);
    });

    it("a ship that cannot fly its leg goes to the operator, with nothing bought and no more refuels", async () => {
      await start[kind]();
      refusedRefuel(5);

      await ticks(6);
      const refuels = sent("refuel").length;
      await ticks(6);

      expect(await takenFor()).toEqual(["refuel_refused"]);
      expect(await events("refuel_refused")).toEqual([expect.objectContaining({ shipSymbol: SHIP, waypoint: MARKET })]);
      expect(await row()).toMatchObject({ manual: true, contractId: null, destinationWaypoint: null });
      expect(sent("purchase")).toEqual([]);
      expect(sent("refuel")).toHaveLength(refuels);
      expect(refuels).toBe(2);
    });

    it("with goods aboard the same, and they stay aboard", async () => {
      await start[kind]();
      await tasks().save({ ...(await row()), phase: carrying, tradeSymbol: "IRON_ORE" });
      world.load(world.ship, 20);
      refusedRefuel(5);

      await ticks(8);

      expect(await takenFor()).toEqual(["refuel_refused"]);
      expect(world.ship.cargo.units).toBe(20);
      expect(sent("refuel")).toHaveLength(2);
    });

    it.each(["orbit", "navigate"])("ends at the usual limit where %s is refused too", async (action) => {
      await start[kind]();
      await tasks().save({ ...(await row()), phase: carrying, tradeSymbol: "IRON_ORE" });
      world.load(world.ship, 20);
      refusedRefuel(30);
      world.refused.set(action, 400);

      await ticks(30);

      expect(await takenFor()).toEqual(["refuel_refused"]);
      expect(await events("refuel_refused")).toHaveLength(1);
      expect(sent("refuel")).toHaveLength(3);
      expect(sent(action)).toHaveLength(3);
    });

    it("keeps the ship where the flight after the refusal only fails in passing", async () => {
      await start[kind]();
      await tasks().save({ ...(await row()), phase: carrying, tradeSymbol: "IRON_ORE" });
      world.load(world.ship, 20);
      refusedRefuel(30);
      world.refused.set("navigate", 503);

      await ticks(12);
      expect(await takenFor()).toEqual([]);
      world.refused.delete("navigate");
      await ticks(12);

      expect(sent(handedIn).length).toBeGreaterThan(0);
    });

    it("is told to the operator with an alert", async () => {
      await start[kind]();
      refusedRefuel(5);
      await ticks(6);

      await forceAnomalyTick(app);
      await forceAnomalyTick(app);

      const digest = await request(app).get("/api/automation/v1/anomalies/digest").expect(200);
      const alerts = (digest.body as { anomalies: Anomaly[] }).anomalies.filter((found) => found.type === "refuel_refused");
      expect(alerts).toHaveLength(1);
      expect(anomalyLine(alerts[0])).toContain(`ship \`${SHIP}\`, refuel refused at \`${MARKET}\``);
    });

    /** The purchase is answered by nothing, and the copy does not show it, on the task's last allowed failure. */
    const unclearAtLastFailure = async () => {
      await start[kind]();
      world.ship.cargo.capacity = 20;
      await tasks().save({ ...(await row()), phase: buying });
      await pool.query("UPDATE ship_task SET failure_count = 1000, unrelated_failure_count = 1000");
      world.faults.push({ action: "purchase", carried: true, late: true });
    };

    it("is not dropped while its purchase is unclear, and hands the goods in once it shows", async () => {
      await unclearAtLastFailure();

      await ticks(3);
      expect(await row()).toMatchObject({ taskKind: kind, phase: buying });
      world.reconcile();
      await ticks(12);

      expect(world.unitsBought).toBe(20);
      expect(sent(handedIn).length).toBeGreaterThan(0);
    });

    it("that stays unclear for 30 minutes goes to the operator", async () => {
      await unclearAtLastFailure();

      await ticks(3);
      expect(await takenFor()).toEqual([]);
      clock.advance(31 * 60_000);
      await ticks(2);

      expect(await takenFor()).toEqual(["trade_unclear"]);
      expect(sent("purchase")).toHaveLength(1);
    });
  });
});
