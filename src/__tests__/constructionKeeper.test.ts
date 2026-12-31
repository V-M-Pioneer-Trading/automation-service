import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import type { Pool } from "pg";
import { AutopilotState } from "../autopilotState";
import { ConstructionRepo } from "../construction";
import { ConstructionKeeper, SITE_REFRESH_INTERVAL_MS } from "../constructionKeeper";
import { createPool, migrate } from "../db";
import { createGameClients } from "../gameClients";
import { MACHINE_TOKEN } from "../testSupport/authTokens";
import { ConstructionWorld, material, SYSTEM } from "../testSupport/constructionWorld";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub } from "../testSupport/stubServers";
import { UniverseResetWatcher } from "../universeReset";

// Keeping the stored site fresh while ships are set on it (meta#588): the one thing here that costs a game call.
const T0 = new Date("2026-12-31T12:00:00Z");

describe("the senders of the site's refresh (meta#588)", () => {
  it("is the client method, called from the keeper only: a game call nothing else may spend", () => {
    const src = join(__dirname, "..");
    const mentioning = readdirSync(src)
      .filter((file) => file.endsWith(".ts") && readFileSync(join(src, file), "utf8").includes("refreshConstructionSite"))
      .sort();

    expect(mentioning).toEqual(["constructionKeeper.ts", "gameClients.ts"]);
  });
});

describe("the construction keeper (meta#588)", () => {
  let pool: Pool;
  let world: ConstructionWorld;
  let clock: FakeClock;
  let state: AutopilotState;
  let repo: ConstructionRepo;
  let keeper: ConstructionKeeper;
  let logs: string[];

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await resetDatabase(pool);
    world = new ConstructionWorld();
    await world.start();
    world.refreshed = [material("FAB_MATS", 100, 40)];
    clock = new FakeClock(T0);
    state = new AutopilotState();
    state.arm("shadow");
    repo = new ConstructionRepo(pool, clock);
    logs = [];
    const clients = createGameClients({
      navigationServiceUrl: world.url,
      marketServiceUrl: world.url,
      agentServiceUrl: world.url,
      fleetServiceUrl: world.url,
      authTokenSource: { getToken: () => Promise.resolve(MACHINE_TOKEN) },
    });
    keeper = new ConstructionKeeper({ clients, repo, state, clock, log: (line) => logs.push(line) });
    await repo.setShips(SYSTEM, 1, "user_x");
  });

  afterEach(async () => {
    await keeper.stop();
    await world.close();
  });

  /** A tick `ms` later. */
  const after = async (ms: number) => {
    clock.advance(ms);
    await keeper.forceTick();
  };

  it("reads the site with the machine token, once in 5 minutes", async () => {
    world.refreshed = [material("FAB_MATS", 100, 40)];
    await keeper.forceTick();
    world.site = null;
    await after(SITE_REFRESH_INTERVAL_MS - 1);
    expect(world.refreshes.map((c) => [c.method, c.headers.authorization])).toEqual([["POST", `Bearer ${MACHINE_TOKEN}`]]);

    await after(1);
    expect(world.refreshes).toHaveLength(2);
    expect(SITE_REFRESH_INTERVAL_MS).toBe(300_000);
  });

  it("leaves a site read within the last 5 minutes alone", async () => {
    world.site = { isComplete: false, readAt: new Date(T0.getTime() - 60_000).toISOString(), materials: [] };

    await keeper.forceTick();

    expect(world.refreshes).toEqual([]);
  });

  it("asks for nothing at 0 ships", async () => {
    await repo.setShips(SYSTEM, 0, "user_x");

    await keeper.forceTick();

    expect(world.calls).toEqual([]);
  });

  it.each([
    ["paused", () => { state.pause(); }],
    ["aborted", () => { state.abort(); }],
    ["disarmed", () => { state.restore({ status: "disarmed", mode: null }); }],
  ])("never reads the site while %s", async (_name, stop) => {
    stop();

    await keeper.forceTick();

    expect(world.refreshes).toEqual([]);
  });

  it("reads in live too", async () => {
    state.arm("live");

    await keeper.forceTick();

    expect(world.refreshes).toHaveLength(1);
  });

  it("asks for nothing where no waypoint is under construction", async () => {
    world.underConstruction = false;

    await keeper.forceTick();

    expect(world.refreshes).toEqual([]);
  });

  it("takes a 403 quietly: one log line, the same slow rate, no event, and it works once allowed", async () => {
    world.refreshed = 403;
    await keeper.forceTick();
    await after(60_000);
    await after(SITE_REFRESH_INTERVAL_MS);

    expect(world.refreshes).toHaveLength(2);
    expect(logs).toHaveLength(1);
    expect((await pool.query("SELECT 1 FROM event_log WHERE type <> 'construction_ships_changed'")).rows).toEqual([]);

    world.refreshed = [material("FAB_MATS", 100, 40)];
    await after(SITE_REFRESH_INTERVAL_MS);
    expect(world.refreshes).toHaveLength(3);
    expect(logs).toHaveLength(2);
    expect(logs[1]).toContain("recovered");
  });

  it("records the supplies of a site it has seen from the stored read, at 0 ships too", async () => {
    await repo.record("X1-AB-I50", { readAt: T0.toISOString(), materials: [material("FAB_MATS", 100, 10)] });
    await repo.setShips(SYSTEM, 0, "user_x");
    world.site = { isComplete: false, readAt: T0.toISOString(), materials: [material("FAB_MATS", 100, 30)] };

    await keeper.forceTick();

    expect(world.refreshes).toEqual([]);
    expect((await repo.supplied("X1-AB-I50", "FAB_MATS", 30, new Date(0)))?.units).toBe(20);
  });

  it("sets the number back to 0 on a game reset, with an event, and drops the old counts", async () => {
    await repo.record("X1-AB-I50", { readAt: T0.toISOString(), materials: [material("FAB_MATS", 100, 10)] });
    let resetDate = "2026-12-14T00:00:00Z";
    const status = await startStub(() => ({ status: 200, body: { resetDate } }));
    const watcher = new UniverseResetWatcher({ pool, clock, statusUrl: status.url, log: () => undefined });
    await watcher.forceTick();
    expect(await repo.ships(SYSTEM)).toBe(1);

    resetDate = "2027-01-11T00:00:00Z";
    await watcher.forceTick();

    expect(await repo.ships(SYSTEM)).toBe(0);
    expect(await repo.sites()).toEqual([]);
    const { rows } = await pool.query<{ detail: unknown }>("SELECT detail FROM event_log WHERE type = 'construction_ships_changed' ORDER BY id DESC LIMIT 1");
    expect(rows[0].detail).toEqual({ systemSymbol: SYSTEM, from: 1, to: 0, actor: null, reason: "universe_reset" });
    await status.close();
  });
});
