/**
 * @file meta#132: the dock time of scout and contract tasks is measured, and interrupted tasks give no sample.
 * Seams: the scheduler tick and `GET /planner/model`. Real app, real Postgres, stub game.
 */

jest.mock("../gameClients", () => ({
  ...jest.requireActual<object>("../gameClients"),
  createGameClients: () =>
    jest.requireActual<{ delegatingClients: () => unknown }>("../testSupport/pauseHarness").delegatingClients(),
}));

import type { Express } from "express";
import request from "supertest";
import { UpstreamCallError, type Contract } from "../gameClients";
import { ShipTaskRepo } from "../shipTaskRepo";
import { bearer } from "../testSupport/authTokens";
import { stopBackgroundSchedulers } from "../testSupport/appHooks";
import { createTestApp } from "../testSupport/createTestApp";
import { BASE, contractOf, MARKET, OTHER, Rig, SHIP } from "../testSupport/pauseHarness";
import { fuelAtFive } from "../testSupport/resetDatabase";

const rig = new Rig();
/** Apps a test started itself (a restart), aborted so they let go of the dispatch lock. */
const restarted: Express[] = [];

beforeAll(() => rig.start());
afterAll(() => rig.stop());
beforeEach(async () => {
  await rig.reset();
  await fuelAtFive(rig.pool);
  rig.game.ship = { ...rig.game.ship, nav: { ...rig.game.ship.nav, status: "DOCKED" } };
});
afterEach(async () => {
  jest.restoreAllMocks();
  for (const app of restarted.splice(0)) {
    await request(app).post(`${BASE}/abort`).set("Authorization", bearer());
    await stopBackgroundSchedulers(app);
  }
  await rig.close();
});

/** 0.01 h. */
const DOCK_MS = 36_000;

const samples = async () =>
  (await rig.pool.query<{ task_kind: string; task_hours: number; travel_distance: number }>("SELECT task_kind, task_hours, travel_distance FROM dwell_observation ORDER BY id")).rows;
const arm = async (mode: "live" | "shadow" = "live") => {
  expect((await rig.arm(mode)).status).toBe(200);
};
const scoutOn = () => rig.pool.query("UPDATE knob SET value = 5000 WHERE name = 'scout.creditsPerRefresh'");

/** Arms and ticks until the ship holds a scout task for the market it sits at. */
const assignScout = async () => {
  await scoutOn();
  await arm();
  await rig.tick();
  expect((await rig.one()).taskKind).toBe("scout");
};
const finishScout = async (ticks = 2) => {
  rig.clock.advance(DOCK_MS);
  await rig.tick(ticks);
};

/** A contract bought, delivered and fulfilled at the market the ship sits at. */
const offer = (fulfilledUnits = 0): Contract => {
  const c = contractOf("C-1");
  return { ...c, accepted: true, terms: { ...c.terms, deliver: [{ ...c.terms.deliver[0], destinationSymbol: MARKET, unitsFulfilled: fulfilledUnits }] } };
};
const assignContract = async () => {
  rig.game.offered = [{ ...offer(), accepted: false }];
  rig.game.clients.purchase = () => {
    rig.game.ship = { ...rig.game.ship, cargo: { capacity: 10, units: 2, inventory: [{ symbol: "IRON_ORE", units: 2 }] } };
    return Promise.resolve({ data: { transaction: { totalPrice: 10 } } });
  };
  await arm();
  await rig.tick();
  expect((await rig.one()).taskKind).toBe("contract");
  rig.game.offered = [offer()];
};
/** Ticks until the task is idle, without letting the ship take new work. */
const runToIdle = async () => {
  for (let i = 0; i < 12 && (await rig.one()).contractId !== null; i++) await rig.tick();
  expect((await rig.one()).contractId).toBeNull();
};

const model = async () =>
  (await request(rig.app).get("/api/automation/v1/planner/model")).body as {
    model: { transactOverheadHours: number; provenance: { transactOverhead: string; dwellSampleCount: number } };
  };

describe("measured dock time (meta#132)", () => {
  it("measures a finished scout from assignment to idle, and the finishing tick calls the game no more than before", async () => {
    await assignScout();
    expect((await model()).model).toMatchObject({ transactOverheadHours: 0.1, provenance: { transactOverhead: "prior" } });
    // Nor does the rule that asks for a contract read anything (meta#511).
    await rig.pool.query("UPDATE knob SET value = 0 WHERE name = 'contract.taskWeight'");
    rig.clock.advance(DOCK_MS);
    await rig.tick();
    const before = rig.game.calls.length;
    await rig.tick();

    expect((await rig.one()).asteroidWaypoint).toBeNull();
    // The last one reaches no game (meta#492), and neither do the stored waypoints, asked for a yard (meta#518).
    expect(rig.game.calls.slice(before)).toEqual(["getShips", "getStoredWaypoints", "getStoredMarket", "getFreshMarket", "finishCycle"]);
    expect(await samples()).toEqual([{ task_kind: "scout", task_hours: 0.01, travel_distance: 0 }]);
    expect((await model()).model).toMatchObject({ transactOverheadHours: 0.01, provenance: { transactOverhead: "measured", dwellSampleCount: 1 } });
  });

  it("takes the travelled distance from the task as it was before it went idle", async () => {
    await assignScout();
    await rig.pool.query("UPDATE ship_task SET cycle_travel_distance = 7");
    await finishScout();
    expect(await samples()).toMatchObject([{ travel_distance: 7 }]);
  });

  it("measures a contract task", async () => {
    await assignContract();
    rig.clock.advance(DOCK_MS);
    await runToIdle();
    expect(await samples()).toEqual([{ task_kind: "contract", task_hours: 0.01, travel_distance: 0 }]);
  });

  it("writes an observation_write_error and finishes the task when the sample cannot be saved", async () => {
    await assignScout();
    await rig.pool.query("ALTER TABLE dwell_observation ADD CONSTRAINT refuse CHECK (false) NOT VALID");
    try {
      await finishScout();
    } finally {
      await rig.pool.query("ALTER TABLE dwell_observation DROP CONSTRAINT refuse");
    }
    expect((await rig.one()).asteroidWaypoint).toBeNull();
    expect(await rig.events("observation_write_error")).toHaveLength(1);
    expect(await rig.events("mining_tick_error")).toHaveLength(0);
  });

  it("does not time a ship that was in transit when it was assigned", async () => {
    rig.game.ship = { ...rig.game.ship, nav: { ...rig.game.ship.nav, status: "IN_TRANSIT" } };
    await assignScout();
    rig.game.ship = { ...rig.game.ship, nav: { ...rig.game.ship.nav, status: "DOCKED" } };
    await finishScout();
    expect((await rig.one()).asteroidWaypoint).toBeNull();
    expect(await samples()).toEqual([]);
  });

  it.each<[string, () => Promise<unknown>]>([
    ["pause and resume", async () => { await rig.pause(); await rig.tick(); await arm(); }],
    ["a pause and resume between two ticks", async () => { await rig.pause(); await arm(); }],
    ["shadow", async () => { await arm("shadow"); await rig.tick(); await arm(); }],
    ["abort and re-arm", async () => { await rig.abort(); await arm(); }],
    ["a restart", async () => {
      const old = rig.app;
      await stopBackgroundSchedulers(old);
      await request(old).post(`${BASE}/abort`).set("Authorization", bearer());
      rig.app = createTestApp(rig.pool, rig.clock, {
        agentServiceUrl: "http://127.0.0.1:1",
        fleetServiceUrl: "http://127.0.0.1:1",
        navigationServiceUrl: "http://127.0.0.1:1",
        marketServiceUrl: "http://127.0.0.1:1",
        schedulerIntervalMs: 100_000,
        replanIntervalMs: 300_000,
      });
      restarted.push(rig.app);
      await arm();
    }],
    ["a failed tick", async () => {
      const read = rig.game.clients.getShips;
      rig.game.clients.getShips = () => Promise.reject(new UpstreamCallError("down", "unavailable"));
      await rig.tick();
      rig.game.clients.getShips = read;
    }],
    ["a failed action", async () => {
      const read = rig.game.clients.getFreshMarket;
      rig.game.clients.getFreshMarket = () => Promise.reject(new UpstreamCallError("down", "unavailable"));
      await rig.tick(2);
      rig.game.clients.getFreshMarket = read;
    }],
    ["a failed save", async () => {
      jest.spyOn(ShipTaskRepo.prototype, "save").mockRejectedValueOnce(new Error("db"));
      await rig.tick();
    }],
  ])("gives no sample after %s", async (_name, interrupt) => {
    await assignScout();
    rig.clock.advance(DOCK_MS);
    await interrupt();
    await rig.tick(2);
    expect((await rig.one()).asteroidWaypoint).toBeNull();
    expect(await samples()).toEqual([]);
  });

  it("gives no sample for a task taken and handed back in flight", async () => {
    await assignScout();
    rig.game.ship = { ...rig.game.ship, nav: { ...rig.game.ship.nav, status: "IN_TRANSIT" } };
    expect((await rig.take(SHIP)).status).toBe(200);
    expect((await rig.back(SHIP)).status).toBe(200);
    await rig.tick(); // the next task is assigned in flight
    rig.game.ship = { ...rig.game.ship, nav: { ...rig.game.ship.nav, status: "DOCKED" } };
    await finishScout(3);
    expect(await samples()).toEqual([]);
  });

  it("gives no sample for an abandoned task", async () => {
    await rig.pool.query("UPDATE knob SET value = 1 WHERE name = 'mine.failureRetryLimit'");
    await assignScout();
    rig.game.clients.getFreshMarket = () => Promise.reject(new UpstreamCallError("no", "rejected"));
    await finishScout();
    expect((await rig.one()).asteroidWaypoint).toBeNull();
    expect(await rig.events("mining_task_failed")).toHaveLength(1);
    expect(await samples()).toEqual([]);
  });

  it("gives no sample when the purchase finds the goods delivered by hand", async () => {
    await assignContract();
    rig.game.offered = [offer(2)];
    await runToIdle();
    expect(await rig.events("contract_reconciled")).toHaveLength(1);
    expect(await samples()).toEqual([]);
  });

  it("gives no sample when a refused delivery turns out to be done by hand", async () => {
    await assignContract();
    rig.game.clients.deliverContract = () => {
      rig.game.offered = [offer(2)];
      return Promise.reject(new UpstreamCallError("no", "rejected"));
    };
    await runToIdle();
    expect(await rig.events("contract_reconciled")).toHaveLength(1);
    expect(await samples()).toEqual([]);
  });
  it("gives no sample after a fleet read that listed no ships", async () => {
    await assignScout();
    const read = rig.game.clients.getShips;
    rig.game.clients.getShips = () => Promise.resolve([]);
    rig.clock.advance(DOCK_MS);
    await rig.tick();
    rig.game.clients.getShips = read;
    await rig.tick(2);
    expect((await rig.one()).asteroidWaypoint).toBeNull();
    expect(await samples()).toEqual([]);
  });

  it("gives no sample to a ship that left the fleet read and whose release failed", async () => {
    await assignContract();
    const read = rig.game.clients.getShips;
    const contracts = rig.game.clients.getContracts;
    rig.game.clients.getShips = () => Promise.resolve([structuredClone({ ...rig.game.ship, symbol: OTHER })]);
    rig.game.clients.getContracts = () => Promise.reject(new UpstreamCallError("down", "unavailable"));
    rig.clock.advance(DOCK_MS);
    await rig.tick();
    expect((await rig.one()).contractId).not.toBeNull(); // not released
    rig.game.clients.getShips = read;
    rig.game.clients.getContracts = contracts;
    await runToIdle();
    expect(await samples()).toEqual([]);
  });
});

/** Every ship here sits at the market it works, so a score's hours are the dock time alone. */
describe("the planner scores with the measured dock time (meta#132)", () => {
  const measured = (hours: number) =>
    rig.pool.query("INSERT INTO dwell_observation (observed_at, ship_symbol, task_kind, task_hours, travel_distance) VALUES ($1, 'S', 'scout', $2, 0)", [rig.clock.now(), hours]);
  const current = async () =>
    ((await request(rig.app).get(`/api/automation/v1/planner/evaluation?ships=${SHIP}`)).body as { evaluations: { current: { creditsPerHour: number } }[] })
      .evaluations[0].current.creditsPerHour;

  it("in scout scoring", async () => {
    await measured(0.5);
    await assignScout();
    // 5000 credits per refresh x 10 (a market never priced) / 0.5 h; the knob's 0.1 h would say 500000.
    expect(await current()).toBe(100_000);
  });

  it("in contract evaluation and contract scoring", async () => {
    await measured(0.5);
    await assignContract();
    expect((await rig.events("contract_evaluated"))[0].detail.cycleHours).toBe(0.5);
    // 20000 payment - 2 units at 5, over 0.5 h; the knob would say 199900.
    expect(await current()).toBe(39_980);
  });

  it("in the score that gives a contract with a delivery leg to a ship", async () => {
    await measured(0.5);
    rig.game.offered = [{ ...contractOf("C-1"), accepted: true }]; // delivers to DEST, 20 away
    await arm();
    await rig.tick();
    // 20000 payment - 2 units at 5 - 20 fuel at 5 = 19890, over 20 / 30 h flight + 0.5 h; the knob would say 25943.48.
    expect((await rig.events("planner_assignment"))[0].detail.contractScore).toBeCloseTo(19890 / (20 / 30 + 0.5), 2);
  });

  it("takes a measured 0 h as measured, so a target at distance 0 is not viable", async () => {
    await measured(0);
    await scoutOn();
    await arm();
    await rig.tick();
    expect((await rig.one()).asteroidWaypoint).toBeNull();
    expect(await rig.events("planner_no_viable_target")).toHaveLength(1);
  });
});
