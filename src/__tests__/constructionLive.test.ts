/**
 * @file meta#589: in armed Live the autopilot puts ships on a construction site by itself. Real scheduler ticks and
 * Postgres against the stub game (`testSupport/world.ts`).
 */

import type { Express } from "express";
import type { Pool } from "pg";
import request from "supertest";
import { ConstructionRepo } from "../construction";
import { ContractRepo } from "../contractRepo";
import { createPool, migrate } from "../db";
import { autopilotRestored, stopSchedulers } from "../server";
import { ShipTaskRepo } from "../shipTaskRepo";
import { writeTradeNote } from "../tradeNote";
import { forceFleetTick, stopBackgroundSchedulers } from "../testSupport/appHooks";
import { bearer } from "../testSupport/authTokens";
import { createTestApp } from "../testSupport/createTestApp";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Stub } from "../testSupport/stubServers";
import { CONTRACT, DEST, MARKET, SHIP, T0, World } from "../testSupport/world";

const BASE = "/api/automation/v1/autopilot";
const SYSTEM = "X1-TEST";
const B = "OTHER-2";
const C = "THIRD-3";

describe("ships work on a construction site by themselves in Live (meta#589)", () => {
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
    world.volume = 20;
    world.chargesPurchases = true;
    world.setSite(1000);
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

  const newApp = async (mode = "live"): Promise<Express> => {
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
    await request(app).post(`${BASE}/arm`).set("Authorization", bearer()).send({ mode });
    return app;
  };
  const tick = async (app: Express, times = 1) => {
    for (let i = 0; i < times; i++) {
      await forceFleetTick(app);
      clock.advance(5000);
    }
  };
  const tasks = () => new ShipTaskRepo(pool, clock);
  const setNumber = (n: number) => new ConstructionRepo(pool, clock).setShips(SYSTEM, n, null);
  const fleet = (...symbols: string[]) => {
    for (const symbol of symbols) if (!world.ships.has(symbol)) world.addShip(symbol);
  };
  const events = async (type: string) =>
    (await pool.query<{ detail: Record<string, unknown> }>("SELECT detail FROM event_log WHERE type = $1 ORDER BY id", [type])).rows.map((r) => r.detail);
  const assigned = async () => (await events("construction_assigned")).map((e) => e.shipSymbol);
  const ended = async () => (await events("construction_ended")).map((e) => e.reason);
  const purchases = () => stub.calls.filter((c) => c.method === "POST" && c.url.endsWith("/purchase"));
  const drive = async (app: Express, done: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 300; i++) {
      if (await done()) return;
      await tick(app);
      if (i % 40 === 39) world.reconcile();
    }
    throw new Error("never done");
  };
  const floor = (app: Express, value: number) =>
    request(app).put("/api/automation/v1/planner/knobs/credit.reserveFloor").set("Authorization", bearer()).send({ value }).expect(200);
  /** The accepted contract of the world, waiting for a ship. */
  const contractWaits = async (over: { operatorAccepted?: boolean; totalPayment?: number } = {}) => {
    world.contract.fulfilled = false;
    world.contract.terms.deliver[0].unitsRequired = 40;
    await new ContractRepo(pool, clock).record({
      contractId: CONTRACT, tradeSymbol: "IRON_ORE", destinationWaypoint: DEST, unitsRequired: 40, totalPayment: over.totalPayment ?? 91_000,
      status: "accepted", expectedProfit: 80_000, cycleHours: 1, travelDistance: 40, procurementMarket: MARKET,
      operatorAccepted: over.operatorAccepted ?? false,
    });
  };
  const kindOf = async (ship: string) => (await tasks().get(ship))?.taskKind;

  it("puts as many ships on the site as the number says, no third, and the same two after a restart", async () => {
    fleet(B, C);
    await setNumber(2);
    const app = await newApp();
    await drive(app, () => world.unitsSupplied >= 160);
    const two = new Set(await assigned());
    expect(two.size).toBe(2);
    await stopSchedulers(app);
    apps = apps.filter((a) => a !== app);
    const again = await newApp();
    await drive(again, () => world.unitsSupplied >= 320);
    expect(new Set(await assigned())).toEqual(two);
  });

  it("does nothing by itself in Shadow or while paused", async () => {
    await setNumber(1);
    await tick(await newApp("shadow"), 5);
    expect(await assigned()).toEqual([]);
    const app = await newApp();
    await request(app).post(`${BASE}/pause`).set("Authorization", bearer()).expect(200);
    await tick(app, 5);
    expect(await assigned()).toEqual([]);
    expect(purchases()).toEqual([]);
  });

  it("takes no ship that is manual or pinned", async () => {
    fleet(B);
    await setNumber(2);
    const app = await newApp("shadow");
    await request(app).post(`${BASE}/ships/${SHIP}/manual`).set("Authorization", bearer()).expect(200);
    await request(app).post(`${BASE}/ships/${B}/pin`).set("Authorization", bearer()).send({ kind: "mining" }).expect(200);
    await tick(await newApp(), 5);
    expect(await assigned()).toEqual([]);
  });

  it.each([false, true])("gives the one ship the contract, though the site has its one place free (accepted by hand: %s)", async (operatorAccepted) => {
    await setNumber(1);
    await contractWaits({ operatorAccepted });
    await tick(await newApp(), 1);
    expect(await kindOf(SHIP)).toBe("contract");
    expect(await assigned()).toEqual([]);
  });

  it.each([false, true])("gives a waiting contract a ship before the site (accepted by hand: %s)", async (operatorAccepted) => {
    fleet(B);
    await setNumber(1);
    await contractWaits({ operatorAccepted });
    await tick(await newApp(), 2);
    expect([await kindOf(SHIP), await kindOf(B)].sort()).toEqual(["construction", "contract"]);
  });

  it("leaves the planner's own choice between the kinds: the site goes before other work that pays more than the contract", async () => {
    await setNumber(1);
    await contractWaits();
    const app = await newApp();
    await request(app).put("/api/automation/v1/planner/knobs/scout.creditsPerRefresh").set("Authorization", bearer()).send({ value: 100_000 }).expect(200);
    clock.advance(24 * 60 * 60 * 1000);
    world.readSite();
    await tick(app, 2);
    expect(await kindOf(SHIP)).toBe("construction");
  });

  it("does not keep ships from the site for a contract that is put off and cannot be served now", async () => {
    await setNumber(1);
    // It pays less than its goods cost: the price on record puts it off and keeps it off.
    world.contract.terms.payment = { onAccepted: 0, onFulfilled: 1 };
    await contractWaits({ totalPayment: 1 });
    await pool.query("UPDATE contract SET put_off_at = $1, expected_profit = -1 WHERE contract_id = $2", [clock.now(), CONTRACT]);
    await tick(await newApp(), 2);
    expect(await assigned()).toEqual([SHIP]);
  });

  it("starts and releases nothing in circles while the money hovers around one batch above the floor", async () => {
    await setNumber(1);
    const app = await newApp();
    await floor(app, 1000);
    for (let i = 0; i < 30; i++) {
      world.credits = i % 2 === 0 ? 1250 : 1150;
      await tick(app, 2);
      world.reconcile();
    }
    expect(await assigned()).toEqual([]);
    world.credits = 1600;
    await drive(app, async () => (await assigned()).length === 1);
  });

  it("starts one ship where the money pays one load", async () => {
    fleet(B);
    await setNumber(2);
    const app = await newApp("shadow");
    await floor(app, 1000);
    world.credits = 1600;
    await tick(await newApp(), 2);
    expect(await assigned()).toHaveLength(1);
  });

  it("does not send a refused purchase over and over", async () => {
    await setNumber(1);
    world.refused.set("purchase", 400);
    const app = await newApp();
    await tick(app, 60);
    expect(purchases().length).toBeLessThanOrEqual(3);
  });

  it("says once that the site is complete", async () => {
    world.setSite(40);
    await setNumber(1);
    const app = await newApp();
    await drive(app, async () => (await ended()).length > 0);
    await tick(app, 10);
    expect(await events("construction_ended")).toEqual([{ systemSymbol: SYSTEM, waypoint: DEST, reason: "complete" }]);
    expect((await tasks().get(SHIP))?.constructionSite).toBeUndefined();
  });

  it("says once that the site is complete when somebody else finishes it", async () => {
    world.setSite(40);
    await setNumber(1);
    const app = await newApp();
    await tick(app, 1);
    expect(await assigned()).toEqual([SHIP]);
    world.site = { isComplete: true, materials: [{ tradeSymbol: "IRON_ORE", required: 40, fulfilled: 40 }] };
    world.readSite();
    await drive(app, async () => (await ended()).length > 0);
    await tick(app, 10);
    expect(await ended()).toEqual(["complete"]);
    expect((await tasks().get(SHIP))?.constructionSite).toBeUndefined();
  });

  /** Runs `act` once the tick has picked the ship and waits for the locks it writes under. */
  const whileAssigning = async (app: Express, act: () => Promise<unknown>) => {
    const other = await pool.connect();
    try {
      await other.query("BEGIN");
      await other.query("SELECT 1 FROM construction_setting WHERE system_symbol = $1 FOR UPDATE", [SYSTEM]);
      const ticking = forceFleetTick(app);
      const waiting = async () => (await pool.query("SELECT 1 FROM pg_locks WHERE NOT granted")).rowCount !== 0;
      for (let i = 0; i < 100 && !(await waiting()); i++) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await waiting()).toBe(true);
      // Not awaited before the commit: abort and pause answer once the running tick has ended.
      const acted = Promise.resolve(act());
      await Promise.race([acted, new Promise((resolve) => setTimeout(resolve, 1000))]);
      await other.query("COMMIT");
      await Promise.all([ticking, acted]);
    } finally {
      await other.query("ROLLBACK").catch(() => undefined);
      other.release();
    }
  };

  const post = (app: Express, path: string, body?: object) => () =>
    request(app).post(`${BASE}/${path}`).set("Authorization", bearer()).send(body).expect(200);
  it.each<[string, (app: Express) => () => Promise<unknown>]>([
    ["the autopilot is aborted", (app) => post(app, "abort")],
    ["the autopilot is paused", (app) => post(app, "pause")],
    ["the ship is taken by hand", (app) => post(app, `ships/${SHIP}/manual`)],
    ["the ship is pinned", (app) => post(app, `ships/${SHIP}/pin`, { kind: "mining" })],
    [
      "a trade of the ship is noted as unanswered",
      () => () =>
        writeTradeNote(pool, SHIP, {
          action: "supply", good: "IRON_ORE", units: 40, waypoint: DEST, heldBefore: 40, price: null,
          contractId: null, cycleId: null, more: false, sentAt: clock.now().toISOString(),
        }),
    ],
  ])("writes nothing when %s during the assignment", async (_what, act) => {
    await setNumber(1);
    const app = await newApp();
    await whileAssigning(app, act(app));
    expect(await assigned()).toEqual([]);
    expect((await tasks().get(SHIP))?.constructionSite).toBeUndefined();
  });

  it("says once that nothing has a seller, and again after a new number or once it could be brought again", async () => {
    world.storedSite = { isComplete: false, materials: [{ tradeSymbol: "FAB_MATS", required: 40, fulfilled: 0 }], readAt: T0.toISOString() };
    await setNumber(1);
    const app = await newApp();
    await tick(app, 10);
    expect(await ended()).toEqual(["no-seller"]);
    await setNumber(2);
    await tick(app, 10);
    expect(await ended()).toEqual(["no-seller", "no-seller"]);
    const site = world.storedSite;
    world.storedSite = { ...site, materials: [{ tradeSymbol: "IRON_ORE", required: 40, fulfilled: 0 }] };
    world.credits = 0;
    await tick(app, 3);
    world.storedSite = site;
    await tick(app, 3);
    expect(await ended()).toEqual(["no-seller", "no-seller", "no-seller"]);
  });

  it("adds no game call for an idle ship with a free place and nothing to pick", async () => {
    await setNumber(1);
    const app = await newApp();
    world.credits = 0;
    await tick(app, 5);
    const before = stub.calls.length;
    await tick(app, 10);
    const games = stub.calls.slice(before).filter((c) => c.method !== "GET" || c.url.includes("forceRefresh") || !/^\/(copy|earnings|systems|waypoints)/.test(c.url));
    expect(games).toEqual([]);
    expect(await assigned()).toEqual([]);
  });
});
