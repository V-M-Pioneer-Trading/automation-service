import type { Express } from "express";
import request from "supertest";
import { forceFleetTick, stopBackgroundSchedulers } from "../testSupport/appHooks";
import { bearer } from "../testSupport/authTokens";
import { createTestApp } from "../testSupport/createTestApp";
import { BASE, BELT, OTHER, Rig, SHIP } from "../testSupport/pauseHarness";

jest.mock("../gameClients", () => ({
  ...jest.requireActual<Record<string, unknown>>("../gameClients"),
  createGameClients: () => jest.requireActual<{ delegatingClients: () => unknown }>("../testSupport/pauseHarness").delegatingClients(),
}));

/** meta#424: the lock holder's session dies in the middle of a tick, with a second instance beside it. */
describe("the dispatch lock is lost mid-tick (meta#424)", () => {
  const rig = new Rig();
  beforeAll(() => rig.start());
  afterAll(() => rig.stop());
  beforeEach(async () => {
    await rig.reset();
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await rig.close();
  });

  const killLockHolder = async (): Promise<void> => {
    // pg_locks lists the whole server: without the database, this kills the locks of a suite running beside this one (meta#468).
    const { rows } = await rig.pool.query(
      `SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()
         AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`
    );
    expect(rows).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 200));
  };

  /** Two working ships, MINING-1 walked second (symbol order: OTHER-7 is after it), each one `navigate` away. */
  const twoShips = async (): Promise<void> => {
    const first = rig.game.ship;
    rig.game.clients.getShips = () => Promise.resolve([first, { ...first, symbol: OTHER }].map((s) => structuredClone(s)));
    for (const ship of [SHIP, OTHER]) await rig.seed({ taskKind: "mining", phase: "TRAVEL_TO_ASTEROID", asteroidWaypoint: BELT }, ship);
  };
  /** A second process on the same database and game. */
  const replica = async (): Promise<Express> => {
    const app = createTestApp(rig.pool, rig.clock, {
      agentServiceUrl: "http://127.0.0.1:1",
      fleetServiceUrl: "http://127.0.0.1:1",
      navigationServiceUrl: "http://127.0.0.1:1",
      marketServiceUrl: "http://127.0.0.1:1",
      schedulerIntervalMs: 100_000,
      replanIntervalMs: 300_000,
    });
    expect((await request(app).post(`${BASE}/arm`).set("Authorization", bearer()).send({ mode: "live" })).status).toBe(200);
    return app;
  };
  const stopReplica = async (app: Express): Promise<void> => {
    await request(app).post(`${BASE}/abort`).set("Authorization", bearer()).send({});
    await stopBackgroundSchedulers(app);
  };

  it("touches no later ship, keeps the result of the call on its way, and takes the lock again next tick", async () => {
    await twoShips();
    await rig.arm();
    const release = rig.game.hold("navigate");
    const tick = rig.tick();
    await rig.game.entering("navigate");
    await killLockHolder();
    release();
    await tick;
    expect(rig.game.count("navigate")).toBe(1);
    const waiting = async () => (await rig.pool.query("SELECT 1 FROM ship_task WHERE waiting_until IS NOT NULL")).rows.length;
    expect(await waiting()).toBe(1); // the flight is recorded

    await rig.tick();
    expect(rig.game.count("navigate")).toBe(2); // the other ship's, under the lock taken again
  });

  it("a standby that takes over dispatches nothing for a minute, so the holder's call on its way can land", async () => {
    await twoShips();
    await rig.arm();
    const release = rig.game.hold("navigate");
    const tick = rig.tick();
    await rig.game.entering("navigate");
    const app = await replica();
    try {
      await forceFleetTick(app); // standing by
      await killLockHolder();
      await forceFleetTick(app); // takes the lock
      rig.clock.advance(59_999);
      await forceFleetTick(app);
      expect(rig.game.count("navigate")).toBe(1);
      release();
      await tick;
      await rig.tick(); // the old holder now stands by
      expect(rig.game.count("navigate")).toBe(1);
      rig.clock.advance(1);
      await forceFleetTick(app);
      expect(rig.game.count("navigate")).toBe(2); // the other ship only: the first one's flight is recorded
    } finally {
      release();
      await stopReplica(app);
    }
  });

  it("a first holder starts at once", async () => {
    await twoShips();
    await rig.arm();
    await rig.tick();
    expect(rig.game.count("navigate")).toBe(2);
  });
});
