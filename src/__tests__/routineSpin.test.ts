import { forceFleetTick, stopBackgroundSchedulers } from "../testSupport/appHooks";
import request from "supertest";
import type { Pool } from "pg";
import { createPool, migrate } from "../db";
import type { GameClients } from "../gameClients";
import { advanceScoutTask, startScoutTask } from "../scoutTask";
import { ShipTaskRepo } from "../shipTaskRepo";
import { bearer } from "../testSupport/authTokens";
import { createTestApp } from "../testSupport/createTestApp";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { fakeGameClients } from "../testSupport/fakeGameClients";
import { resetDatabase } from "../testSupport/resetDatabase";

/**
 * The spin guard: a built-in whose switch names itself. Its own file, because the mocked routine holds for every
 * app in a file.
 */

jest.mock("../builtInRoutines", () => ({
  scoutRoutine: {
    do: [
      { SCOUT_TRAVEL: { call: "goTo", with: { place: "assignedMarket" } } },
      { spin: { switch: [{ again: { then: "spin" } }] } },
      { SCOUT_REFRESH: { call: "readMarket", with: { place: "assignedMarket" } } },
    ],
  },
}));

const atMarket = {
  symbol: "MINING-1",
  nav: { systemSymbol: "X1", waypointSymbol: "X1-MARKET", status: "IN_ORBIT" as const, route: { arrival: "2026-01-01T00:00:00Z" } },
  cooldown: { expiration: null },
  fuel: { current: 100, capacity: 100 },
  cargo: { units: 0, capacity: 10, inventory: [] },
};

let mockClients: GameClients;
jest.mock("../gameClients", () => ({
  ...jest.requireActual<object>("../gameClients"),
  createGameClients: () => mockClients,
}));

const NOW = new Date("2026-01-01T00:00:00Z");
const SPIN = "routine scout: spin: passed 32 switches without an action";
const emptyTask = {
  shipSymbol: "MINING-1",
  taskKind: "mining" as const,
  phase: "TRAVEL_TO_ASTEROID" as const,
  waitingUntil: null,
  survey: null,
  tradeSymbol: null,
  marketWaypoint: null,
  asteroidWaypoint: null,
  failureCount: 0,
  unrelatedFailureCount: 0,
  contractId: null,
  destinationWaypoint: null,
  unitsDelivered: 0,
  cycleStartedAt: null,
  cycleRevenue: 0,
  cycleTravelDistance: 0,
  cycleUnitsExtracted: 0,
  updatedAt: NOW,
  manual: false,
  pinnedKind: null,
  cycleId: null,
  cycleBeganAt: null,
};

describe("a routine that never reaches an action", () => {
  it("throws, with no game call", async () => {
    const task = startScoutTask(emptyTask, "X1-MARKET");

    await expect(
      advanceScoutTask({ task, ship: atMarket, clients: fakeGameClients({}), clock: { now: () => NOW } })
    ).rejects.toThrow(SPIN);
  });

  describe("on the scheduler", () => {
    let pool: Pool;

    beforeAll(async () => {
      pool = createPool(databaseUrl());
      await migrate(pool);
    });
    beforeEach(async () => {
      await resetDatabase(pool);
    });
    afterAll(async () => {
      await pool.end();
    });

    it("is counted as that ship's failure", async () => {
      const clock = new FakeClock(NOW);
      mockClients = fakeGameClients({
        getShips: () => Promise.resolve([atMarket]),
        getAgent: () => Promise.resolve({ credits: 100_000 }),
        getKnownSystems: () => Promise.resolve([{ symbol: "X1", charted: true }]),
      });
      await new ShipTaskRepo(pool, clock).getOrCreate("MINING-1");
      await new ShipTaskRepo(pool, clock).save(startScoutTask(emptyTask, "X1-MARKET"));
      const app = createTestApp(pool, clock, {
        agentServiceUrl: "http://127.0.0.1:1",
        fleetServiceUrl: "http://127.0.0.1:1",
        navigationServiceUrl: "http://127.0.0.1:1",
        marketServiceUrl: "http://127.0.0.1:1",
        schedulerIntervalMs: 100_000,
        replanIntervalMs: 300_000,
      });

      await request(app).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({ mode: "live" });
      await forceFleetTick(app);
      await request(app).post("/api/automation/v1/autopilot/abort").set("Authorization", bearer());
      await stopBackgroundSchedulers(app);

      const failures = await pool.query("SELECT detail FROM event_log WHERE type = 'mining_tick_error'");
      expect(failures.rows).toEqual([{ detail: expect.objectContaining({ shipSymbol: "MINING-1" }) as unknown }]);
      await expect(new ShipTaskRepo(pool, clock).get("MINING-1")).resolves.toMatchObject({ failureCount: 1, phase: "SCOUT_TRAVEL" });
    });
  });
});
