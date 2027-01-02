import type { Express } from "express";
import type { Pool } from "pg";
import request from "supertest";
import { createPool, migrate } from "../db";
import { MarketIntelRepo } from "../marketIntelRepo";
import { autopilotRestored } from "../server";
import { stopBackgroundSchedulers } from "../testSupport/appHooks";
import { bearer, TEST_ACTOR } from "../testSupport/authTokens";
import { ConstructionWorld, GATE, market, material, SYSTEM } from "../testSupport/constructionWorld";
import { createTestApp } from "../testSupport/createTestApp";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { resetDatabase } from "../testSupport/resetDatabase";

// A construction site as a project (meta#588).
const PATH = `/api/automation/v1/construction/${SYSTEM}`;
const T0 = new Date("2026-12-31T12:00:00Z");
const hoursBefore = (hours: number) => new Date(T0.getTime() - hours * 3_600_000).toISOString();

interface Material {
  tradeSymbol: string;
  state: string;
  seller: { waypoint: string; price: number; readAt: string | null; leastCost: number } | null;
  unreadMarkets: number | null;
  remaining: number;
  supplied: { units: number; since: string } | null;
}

describe("the construction project of a system (meta#588)", () => {
  let pool: Pool;
  let world: ConstructionWorld;
  let app: Express;
  let clock: FakeClock;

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
    clock = new FakeClock(T0);
    app = appNow();
    await autopilotRestored(app);
    world.site = { isComplete: false, readAt: hoursBefore(1), materials: [material("FAB_MATS", 100, 40)] };
  });

  const appNow = () =>
    createTestApp(pool, clock, {
      navigationServiceUrl: world.url,
      marketServiceUrl: world.url,
      agentServiceUrl: world.url,
      fleetServiceUrl: world.url,
      schedulerIntervalMs: 1_000_000_000,
      replanIntervalMs: 1_000_000_000,
    });

  afterEach(async () => {
    await stopBackgroundSchedulers(app);
    await world.close();
  });

  const read = async () => (await request(app).get(PATH).expect(200)).body as {
    systemSymbol: string;
    systemStored: boolean;
    ships: number;
    project: { waypoint: string; type: string; readAt: string | null; materials: Material[]; leastCost: number | null; notInCost: string[] } | null;
  };
  const projectNow = async () => {
    const { project } = await read();
    if (project === null) throw new Error("no project");
    return project;
  };
  const only = async () => (await projectNow()).materials[0];
  const put = (ships: unknown, authorization: string | null = bearer(), path = PATH) => {
    const req = request(app).put(`${path}/ships`);
    if (authorization !== null) void req.set("Authorization", authorization);
    return req.send({ ships });
  };
  const events = async () =>
    (await pool.query<{ detail: unknown }>("SELECT detail FROM event_log WHERE type = 'construction_ships_changed' ORDER BY id")).rows.map((r) => r.detail);

  it("names the cheaper of two sellers, with the time the price was read and the least the rest costs", async () => {
    world.markets = { "X1-AB-A1": market(["FAB_MATS", 900]), "X1-AB-B2": market(["FAB_MATS", 700]) };
    await new MarketIntelRepo(pool, clock).record("X1-AB-B2");

    const body = await read();
    const project = await projectNow();

    expect(body).toMatchObject({ systemSymbol: SYSTEM, systemStored: true, ships: 0 });
    expect(body.project).toMatchObject({ waypoint: GATE, type: "JUMP_GATE", readAt: hoursBefore(1), leastCost: 42_000, notInCost: [] });
    expect(project.materials[0]).toMatchObject({
      tradeSymbol: "FAB_MATS",
      required: 100,
      fulfilled: 40,
      remaining: 60,
      state: "sold",
      seller: { waypoint: "X1-AB-B2", price: 700, readAt: T0.toISOString(), leastCost: 42_000 },
      unreadMarkets: null,
    });
  });

  it("settles a tie by the market's symbol, whatever order the markets come in", async () => {
    world.markets = { "X1-AB-C3": market(["FAB_MATS", 700]), "X1-AB-B2": market(["FAB_MATS", 700]) };

    expect((await only()).seller).toMatchObject({ waypoint: "X1-AB-B2", readAt: null });
  });

  it("says no seller when every market was read, and unknown with the count while some were not", async () => {
    world.markets = { "X1-AB-A1": market(["IRON", 1]) };
    expect(await only()).toMatchObject({ state: "no-seller", seller: null, unreadMarkets: null });

    // Never read, and seen from afar (goods listed, no prices): both are unread.
    world.markets = { ...world.markets, "X1-AB-B2": null, "X1-AB-C3": { exports: ["FAB_MATS"] } };
    expect(await only()).toMatchObject({ state: "unknown", seller: null, unreadMarkets: 2 });
  });

  it("sums the materials that have a seller, names the others, and lets a complete one cost nothing", async () => {
    world.markets = { "X1-AB-A1": market(["FAB_MATS", 10], ["STEEL", 5]) };
    world.site = { isComplete: false, readAt: hoursBefore(1), materials: [material("FAB_MATS", 100, 40), material("CIRCUITS", 10), material("STEEL", 7, 7), material("GLASS", 3, 3)] };

    const project = await projectNow();

    expect(project.leastCost).toBe(600);
    expect(project.notInCost).toEqual(["CIRCUITS"]);
    expect(project.materials[2]).toMatchObject({ state: "sold", remaining: 0, seller: { leastCost: 0 } });
  });

  it("says a site nobody read yet is not read, with no numbers", async () => {
    world.site = null;

    expect((await read()).project).toEqual({ waypoint: GATE, type: "JUMP_GATE", readAt: null, materials: [], leastCost: null, notInCost: [], workers: [], waitingFor: null });
  });

  it("has no project in a system without a site, and says when the system is not stored", async () => {
    world.underConstruction = false;
    expect(await read()).toMatchObject({ systemStored: true, project: null });

    world.stored = false;
    expect(await read()).toMatchObject({ systemStored: false, project: null });
  });

  it("sends only stored reads: no credential, no refresh, so no game call", async () => {
    world.markets = { "X1-AB-A1": market(["FAB_MATS", 10]), "X1-AB-B2": null };
    await put(2).expect(200);

    await read();

    expect(world.calls.length).toBeGreaterThan(0);
    // With ships set, why a place stays empty is asked of the stored copy (meta#589), with this service's own token.
    const copy = world.calls.filter((c) => c.url.startsWith("/copy/"));
    const stores = world.calls.filter((c) => !c.url.startsWith("/copy/"));
    expect(stores.map((c) => [c.method, c.headers.authorization, c.url.includes("refresh")])).toEqual(stores.map(() => ["GET", undefined, false]));
    expect(copy.map((c) => c.method)).toEqual(copy.map(() => "GET"));
  });

  it("answers 502 when a store it reads does not answer, and 400 for a symbol that is no system", async () => {
    await request(app).get("/api/automation/v1/construction/nonsense").expect(400);
    await world.close();
    await request(app).get(PATH).expect(502);
    await world.start();
  });

  /** The stored site shows `fulfilled` as read `hoursAgo`, and the project is read. */
  const look = async (hoursAgo: number, fulfilled: number) => {
    world.site = { isComplete: false, readAt: hoursBefore(hoursAgo), materials: [material("FAB_MATS", 1000, fulfilled)] };
    return (await only()).supplied;
  };

  it("measures what was supplied in the last 6 hours from the changes of the stored count", async () => {
    await look(8, 10);
    await look(3, 10);

    expect(await look(1, 45)).toEqual({ units: 35, since: hoursBefore(6) });
  });

  it("books a rise after a gap from when the count was last seen, over a restart too", async () => {
    await look(72, 10);
    await stopBackgroundSchedulers(app);
    app = appNow();
    await autopilotRestored(app);

    expect(await look(1, 500)).toEqual({ units: 490, since: hoursBefore(72) });
  });

  it("counts from the last time an unchanged count was seen, where that was before the window", async () => {
    await look(9, 40);
    await look(7, 40);

    expect(await look(1, 45)).toEqual({ units: 5, since: hoursBefore(7) });
  });

  it("says nothing of a site nobody read within the window", async () => {
    expect(await look(9, 10)).toBeNull();
    expect(await look(9, 10)).toBeNull();
  });

  it("starts over where the count fell", async () => {
    await look(9, 10);
    await look(8, 90);

    expect(await look(7, 30)).toBeNull();
    expect(await look(1, 40)).toEqual({ units: 10, since: hoursBefore(7) });
    expect(await look(0.5, 5)).toEqual({ units: 0, since: hoursBefore(0.5) });
    expect(await look(0.25, 8)).toEqual({ units: 3, since: hoursBefore(0.5) });
  });

  it("counts supplies only from the first time it saw the site, and says since when", async () => {
    expect(await look(2, 40)).toEqual({ units: 0, since: hoursBefore(2) });
    expect(await look(1, 45)).toEqual({ units: 5, since: hoursBefore(2) });
  });

  it("stores the number of ships, reads it back and makes one event per change with the actor", async () => {
    await put(2).expect(200, { systemSymbol: SYSTEM, ships: 2 });
    expect((await read()).ships).toBe(2);
    await put(2).expect(200);
    await put(0).expect(200);

    expect(await events()).toEqual([
      { systemSymbol: SYSTEM, from: 0, to: 2, actor: TEST_ACTOR },
      { systemSymbol: SYSTEM, from: 2, to: 0, actor: TEST_ACTOR },
    ]);
  });

  it("stores nothing for the default", async () => {
    await put(0).expect(200);

    expect(await events()).toEqual([]);
  });

  it("refuses a caller without fleet:control", async () => {
    await put(1, null).expect(401);
    await put(1, bearer({ scopes: ["planner:advise"] })).expect(403);

    expect((await read()).ships).toBe(0);
  });

  it.each([-1, 6, 1.5, "2", null, undefined])("refuses %j ships", async (ships) => {
    await put(ships).expect(400);

    expect((await read()).ships).toBe(0);
  });

  it("starts nothing when the number is stored", async () => {
    await put(5).expect(200);

    expect(world.calls).toEqual([]);
  });
});
