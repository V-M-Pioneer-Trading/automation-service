/**
 * @file meta#589: the autopilot picks ships for a construction site and proposes each cycle; in Shadow the operator's
 * press starts it. Real scheduler ticks, routes and Postgres against the stub game (`testSupport/world.ts`).
 */

import type { Express } from "express";
import type { Pool } from "pg";
import request from "supertest";
import type { Anomaly } from "../anomaly";
import { ConstructionRepo, blockMaterial } from "../construction";
import { createPool, migrate } from "../db";
import { autopilotRestored, stopSchedulers } from "../server";
import { ShipTaskRepo } from "../shipTaskRepo";
import { ContractRepo } from "../contractRepo";
import { startContractTask } from "../contractTask";
import { writeTradeNote } from "../tradeNote";
import { anomalyLine } from "../webhookDelivery";
import { forceAnomalyTick, forceFleetTick, stopBackgroundSchedulers } from "../testSupport/appHooks";
import { bearer } from "../testSupport/authTokens";
import { createTestApp } from "../testSupport/createTestApp";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Stub } from "../testSupport/stubServers";
import { BELT, CONTRACT, DEST, MARKET, SHIP, T0, World } from "../testSupport/world";

const BASE = "/api/automation/v1/autopilot";
const SYSTEM = "X1-TEST";
const B = "OTHER-2";
const C = "THIRD-3";

interface Evaluation {
  stamp: string;
  current: { kind: string; target: string; creditsPerHour: number | null } | null;
  proposal: { kind: string; target: string; construction?: Record<string, unknown> } | null;
}

describe("picking ships for a construction site (meta#589)", () => {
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

  const newApp = async (): Promise<Express> => {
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
    await request(app).post(`${BASE}/arm`).set("Authorization", bearer()).send({ mode: "shadow" });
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
  const evaluate = async (app: Express, ship = SHIP): Promise<Evaluation> => {
    const res = await request(app).get("/api/automation/v1/planner/evaluation").query({ ships: ship }).expect(200);
    return (res.body as { evaluations: Evaluation[] }).evaluations[0];
  };
  const proposedFor = async (app: Express) => {
    const out: string[] = [];
    for (const ship of world.ships.keys()) if ((await evaluate(app, ship)).proposal?.kind === "construction") out.push(ship);
    return out;
  };
  const press = async (app: Express, ship = SHIP) => {
    const { proposal, stamp } = await evaluate(app, ship);
    return confirm(app, ship, { kind: proposal?.kind, target: proposal?.target, proposal: true, stamp });
  };
  const confirm = (app: Express, ship: string, body: Record<string, unknown>) =>
    request(app).post(`${BASE}/ships/${ship}/cycle`).set("Authorization", bearer()).send(body);
  const sends = () => stub.calls.filter((c) => c.method === "POST");
  const drive = async (app: Express, done: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 300; i++) {
      if (await done()) return;
      await tick(app);
      if (i % 40 === 39) world.reconcile();
    }
    throw new Error("never done");
  };
  const project = async (app: Express) =>
    (
      (await request(app).get(`/api/automation/v1/construction/${SYSTEM}`).expect(200)).body as {
        project: { workers: unknown[]; waitingFor: string | null; materials: { blockedSince: string | null }[] };
      }
    ).project;

  it("proposes the site to as many ships as the number, and to no third", async () => {
    fleet(B, C);
    await setNumber(2);
    const app = await newApp();
    expect(await proposedFor(app)).toEqual([SHIP, B]);
    expect((await evaluate(app)).proposal).toEqual({
      kind: "construction",
      target: DEST,
      construction: { tradeSymbol: "IRON_ORE", market: MARKET, units: 40, estimatedCost: 400 },
    });
    expect((await evaluate(app, C)).proposal).toBeNull();
  });

  it("proposes nothing for a manual, a pinned or a ship that cannot get there and back", async () => {
    fleet(B, C);
    await setNumber(3);
    const app = await newApp();
    await request(app).post(`${BASE}/ships/${SHIP}/manual`).set("Authorization", bearer()).expect(200);
    await request(app).post(`${BASE}/ships/${B}/pin`).set("Authorization", bearer()).send({ kind: "mining" }).expect(200);
    const third = world.ships.get(C);
    if (third === undefined) throw new Error("no ship");
    third.nav.flightMode = "BURN";
    third.fuel = { current: 30, capacity: 30 };
    expect(await proposedFor(app)).toEqual([]);
  });

  it("sends nothing without a press, and one cycle for one press, then proposes again", async () => {
    await setNumber(1);
    const app = await newApp();
    await tick(app, 10);
    expect(sends()).toEqual([]);

    expect((await press(app)).status).toBe(200);
    expect(await events("construction_assigned")).toEqual([{ shipSymbol: SHIP, waypoint: DEST, tradeSymbol: "IRON_ORE", market: MARKET, units: 40 }]);
    expect((await evaluate(app)).current).toMatchObject({ kind: "construction", target: DEST });
    await drive(app, async () => (await events("cycle_ended")).length > 0);
    expect(await events("cycle_ended")).toMatchObject([{ outcome: "completed" }]);
    expect(world.unitsSupplied).toBe(40);

    const after = sends().length;
    await tick(app, 10);
    expect(sends()).toHaveLength(after);
    expect((await evaluate(app)).proposal).toMatchObject({ kind: "construction", target: DEST });
    expect((await tasks().get(SHIP))?.constructionSite).toBe(DEST);
    expect((await press(app)).status).toBe(200);
    await drive(app, () => world.unitsSupplied === 80);
  });

  it("gives the second ship only what the first leaves", async () => {
    fleet(B);
    world.setSite(50);
    await setNumber(2);
    const app = await newApp();
    expect((await press(app)).status).toBe(200);
    expect((await evaluate(app, B)).proposal?.construction).toMatchObject({ units: 10 });
  });

  it("counts the units of a supply still without an answer, whoever sent it", async () => {
    fleet(B);
    world.setSite(60);
    await setNumber(1);
    const app = await newApp();
    await tasks().getOrCreate(SHIP);
    await writeTradeNote(pool, SHIP, {
      action: "supply", good: "IRON_ORE", units: 40, waypoint: DEST, heldBefore: 40, price: null,
      contractId: null, cycleId: null, more: false, sentAt: clock.now().toISOString(),
    });
    await request(app).post(`${BASE}/ships/${SHIP}/manual`).set("Authorization", bearer()).expect(200);
    expect((await evaluate(app, B)).proposal?.construction).toMatchObject({ units: 20 });
  });

  it("refuses a press once the places are taken", async () => {
    fleet(B);
    await setNumber(1);
    const app = await newApp();
    expect((await press(app)).status).toBe(200);
    const { stamp } = await evaluate(app, B);
    const res = await confirm(app, B, { kind: "construction", target: DEST, proposal: true, stamp });
    expect([res.status, res.body]).toMatchObject([409, { error: { message: "proposal-changed" } }]);
    expect(await events("construction_assigned")).toHaveLength(1);
  });

  it("checks the places again where it writes: a number lowered while the press waits refuses it", async () => {
    fleet(B);
    await setNumber(2);
    const app = await newApp();
    expect((await press(app)).status).toBe(200);
    const release = world.hold("navigate");
    world.ship.nav.waypointSymbol = DEST;
    const sent = () => sends().some((c) => c.url.endsWith("/navigate"));
    // The first ticks orbit; the one that flies holds the ship's row until the game answers.
    let ticking: Promise<unknown> = Promise.resolve();
    while (!sent()) {
      const flight = { done: false };
      ticking = forceFleetTick(app).then(() => { flight.done = true; });
      while (!flight.done && !sent()) await new Promise((r) => setTimeout(r, 10));
      clock.advance(5000);
    }
    const { stamp } = await evaluate(app, B);
    const pressing = confirm(app, B, { kind: "construction", target: DEST, proposal: true, stamp }).then((r) => r);
    await new Promise((r) => setTimeout(r, 300));
    await setNumber(1);
    release();
    await ticking;
    expect((await pressing).status).toBe(409);
    expect((await tasks().get(B))?.constructionSite).toBeUndefined();
  });

  it("goes on with an interrupted cycle after a restart, buying once", async () => {
    await setNumber(1);
    let app = await newApp();
    await press(app);
    await drive(app, () => world.unitsBought === 40);
    await stopSchedulers(app);
    apps = [];
    app = await newApp();
    await tick(app, 5);
    expect(world.unitsSupplied).toBe(0);
    expect((await evaluate(app)).proposal).toMatchObject({ kind: "construction", target: DEST });
    expect((await press(app)).status).toBe(200);
    await drive(app, () => world.unitsSupplied === 40);
    expect(world.unitsBought).toBe(40);
  });

  describe("a site that ends with its material aboard", () => {
    const loaded = async (): Promise<Express> => {
      await setNumber(1);
      const app = await newApp();
      await press(app);
      await drive(app, () => world.unitsBought === 40);
      return app;
    };
    const finishSite = () => {
      world.site = { isComplete: true, materials: [{ tradeSymbol: "IRON_ORE", required: 1000, fulfilled: 1000 }] };
      world.readSite();
    };
    const handedOver = async (app: Express, reason: string) => {
      await drive(app, async () => (await tasks().get(SHIP))?.manual === true);
      await tick(app, 5);
      expect(await events("construction_leftover")).toEqual([{ shipSymbol: SHIP, waypoint: DEST, tradeSymbol: "IRON_ORE", units: 40, reason }]);
      expect(await events("ship_manual_control_taken")).toEqual([
        { shipSymbol: SHIP, actor: "system:autopilot", reason: "construction_leftover" },
      ]);
      expect(world.ship.cargo.units).toBe(40);
      expect(sends().filter((c) => c.url.endsWith("/sell"))).toEqual([]);
      expect((await tasks().get(SHIP))?.constructionSite).toBeUndefined();
    };

    it("hands the ship to the operator with one alert that names ship, good, units and site", async () => {
      const app = await loaded();
      finishSite();
      await handedOver(app, "site-complete");
      expect(await events("cycle_ended")).toMatchObject([{ outcome: "taken" }]);
      await forceAnomalyTick(app);
      await forceAnomalyTick(app);
      const digest = await request(app).get("/api/automation/v1/anomalies/digest").expect(200);
      const alerts = (digest.body as { anomalies: Anomaly[] }).anomalies.filter((found) => found.type === "construction_leftover");
      expect(alerts).toHaveLength(1);
      expect(anomalyLine(alerts[0])).toContain(`ship \`${SHIP}\`, 40 \`IRON_ORE\` aboard, site \`${DEST}\``);
    });

    it("does the same when the site refuses the material", async () => {
      const app = await loaded();
      world.refused.set("construction", 400);
      await handedOver(app, "refused");
    });

    it("releases a ship with an empty hold as before", async () => {
      await setNumber(1);
      const app = await newApp();
      await press(app);
      finishSite();
      await drive(app, async () => (await events("construction_released")).length > 0);
      expect((await tasks().get(SHIP))?.manual).toBe(false);
      expect(await events("construction_leftover")).toEqual([]);
    });
  });

  describe("the construction read", () => {
    it("names the members, what they do and no reason while a ship is proposed", async () => {
      await setNumber(1);
      const app = await newApp();
      expect(await project(app)).toMatchObject({ workers: [], waitingFor: null, materials: [{ blockedSince: null }] });
      await press(app);
      expect((await project(app)).workers).toEqual([{ shipSymbol: SHIP, phase: "CONSTRUCTION_TRAVEL_TO_MARKET", tradeSymbol: "IRON_ORE", units: 40 }]);
      await drive(app, async () => (await events("cycle_ended")).length > 0);
      expect((await project(app)).workers).toEqual([{ shipSymbol: SHIP, phase: null, tradeSymbol: null, units: null }]);
    });

    it("says why places are empty", async () => {
      await setNumber(1);
      const app = await newApp();
      world.credits = 5;
      expect((await project(app)).waitingFor).toBe("reserve-floor");
      world.credits = 1_000_000;
      world.ship.cargo.capacity = 0;
      expect((await project(app)).waitingFor).toBe("no-ship");
      world.storedSite = null;
      expect((await project(app)).waitingFor).toBe("site-not-read");
      await setNumber(0);
      expect((await project(app)).waitingFor).toBeNull();
    });

    it("says since when a material is blocked", async () => {
      await setNumber(1);
      const app = await newApp();
      await blockMaterial(pool, DEST, "IRON_ORE", clock.now());
      expect(await project(app)).toMatchObject({ waitingFor: "site-not-read", materials: [{ blockedSince: T0.toISOString() }] });
    });
  });

  it("starts and releases nothing in circles while the money hovers around one batch above the floor", async () => {
    await setNumber(1);
    const app = await newApp();
    await request(app).put("/api/automation/v1/planner/knobs/credit.reserveFloor").set("Authorization", bearer()).send({ value: 1000 }).expect(200);
    // One batch is 20 units at 10.
    for (let i = 0; i < 20; i++) {
      world.credits = 1250;
      if ((await evaluate(app)).proposal?.kind === "construction") await press(app);
      world.credits = 1150;
      await tick(app, 3);
      world.reconcile();
    }
    expect(await events("construction_assigned")).toEqual([]);
    expect(await events("construction_released")).toEqual([]);
    expect((await project(app)).waitingFor).toBe("reserve-floor");
    // The load (400) and one batch more: the work starts.
    world.credits = 1600;
    expect((await press(app)).status).toBe(200);
  });

  it("proposes nothing to a ship with goods of other work aboard", async () => {
    await setNumber(1);
    const app = await newApp();
    world.ship.cargo = { ...world.ship.cargo, units: 30, inventory: [{ symbol: "COPPER_ORE", units: 30 }] };
    expect((await evaluate(app)).proposal?.kind).not.toBe("construction");
  });

  it("holds back what another ship's contract has yet to buy, also at picking", async () => {
    fleet(B);
    await setNumber(1);
    const app = await newApp();
    world.contract = { ...world.contract, fulfilled: false };
    world.contract.terms.deliver[0].unitsRequired = 40;
    const contracts = new ContractRepo(pool, clock);
    await contracts.record({
      contractId: CONTRACT, tradeSymbol: "IRON_ORE", destinationWaypoint: DEST, unitsRequired: 40, totalPayment: 91_000,
      status: "accepted", expectedProfit: 80_000, cycleHours: 1, travelDistance: 40, procurementMarket: MARKET, operatorAccepted: false,
    });
    const claimed = await contracts.claim(CONTRACT);
    if (claimed === null) throw new Error("not claimed");
    await tasks().save({ ...startContractTask(await tasks().getOrCreate(B), claimed), phase: "CONTRACT_PURCHASE" });
    await request(app).put("/api/automation/v1/planner/knobs/credit.reserveFloor").set("Authorization", bearer()).send({ value: 1000 }).expect(200);
    // The contract ship still has 11 000 to spend: with that and the floor, 500 are free, and a load and a batch cost 600.
    world.credits = 12_500;
    expect((await evaluate(app)).proposal?.kind).not.toBe("construction");
    world.credits = 12_600;
    expect((await evaluate(app)).proposal?.kind).toBe("construction");
  });

  it("keeps no member when the supply of a confirmed cycle finishes the site", async () => {
    world.setSite(40);
    await setNumber(1);
    const app = await newApp();
    await press(app);
    await drive(app, async () => (await events("cycle_ended")).length > 0);
    expect(world.unitsSupplied).toBe(40);
    expect((await tasks().get(SHIP))?.constructionSite).toBeUndefined();
  });

  it("hands no ship over without the event that raises the alert", async () => {
    await setNumber(1);
    const app = await newApp();
    await press(app);
    await drive(app, () => world.unitsBought === 40);
    await pool.query(`CREATE OR REPLACE FUNCTION no_leftover() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN IF NEW.type = 'construction_leftover' THEN RAISE EXCEPTION 'no'; END IF; RETURN NEW; END $$`);
    await pool.query("CREATE TRIGGER no_leftover BEFORE INSERT ON event_log FOR EACH ROW EXECUTE FUNCTION no_leftover()");
    try {
      world.site = { isComplete: true, materials: [{ tradeSymbol: "IRON_ORE", required: 1000, fulfilled: 1000 }] };
      world.readSite();
      await tick(app, 60);
      world.reconcile();
      expect((await tasks().get(SHIP))?.manual).toBe(false);
    } finally {
      await pool.query("DROP TRIGGER no_leftover ON event_log");
    }
    await drive(app, async () => (await tasks().get(SHIP))?.manual === true);
    expect(await events("construction_leftover")).toHaveLength(1);
  });

  it.each([false, true])("proposes a waiting contract before the site, as Live takes it (accepted by hand: %s)", async (operatorAccepted) => {
    await setNumber(1);
    const app = await newApp();
    world.contract = { ...world.contract, fulfilled: false };
    world.contract.terms.deliver[0].unitsRequired = 40;
    await new ContractRepo(pool, clock).record({
      contractId: CONTRACT, tradeSymbol: "IRON_ORE", destinationWaypoint: DEST, unitsRequired: 40, totalPayment: 91_000,
      status: "accepted", expectedProfit: 80_000, cycleHours: 1, travelDistance: 40, procurementMarket: MARKET, operatorAccepted,
    });
    expect((await evaluate(app)).proposal).toMatchObject({ kind: "contract", target: CONTRACT });
  });

  it("takes the number before the ship's row when pressed, as a number change does", async () => {
    await setNumber(1);
    const app = await newApp();
    await tasks().getOrCreate(SHIP);
    const { stamp } = await evaluate(app);
    const other = await pool.connect();
    try {
      await other.query("BEGIN");
      await other.query("SELECT 1 FROM construction_setting WHERE system_symbol = $1 FOR UPDATE", [SYSTEM]);
      const pressed = confirm(app, SHIP, { kind: "construction", target: DEST, proposal: true, stamp }).then((res) => res.status);
      const waiting = async () => (await pool.query("SELECT 1 FROM pg_locks WHERE NOT granted")).rowCount !== 0;
      for (let i = 0; i < 100 && !(await waiting()); i++) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await waiting()).toBe(true);
      // The waiting press must not hold the row a number change locks next.
      await expect(other.query("SELECT 1 FROM ship_task WHERE ship_symbol = $1 FOR UPDATE NOWAIT", [SHIP])).resolves.toMatchObject({ rowCount: 1 });
      await other.query("COMMIT");
      expect(await pressed).toBe(200);
    } finally {
      await other.query("ROLLBACK").catch(() => undefined);
      other.release();
    }
  });

  it("answers a press that meets a number change, without a deadlock", async () => {
    await setNumber(1);
    const app = await newApp();
    await press(app);
    await drive(app, async () => (await events("cycle_ended")).length > 0);
    const { stamp } = await evaluate(app);
    // The order of `setShips`: the number, then the members between two cycles.
    const other = await pool.connect();
    try {
      await other.query("BEGIN");
      await other.query("SELECT 1 FROM construction_setting WHERE system_symbol = $1 FOR UPDATE", [SYSTEM]);
      const pressed = confirm(app, SHIP, { kind: "construction", target: DEST, proposal: true, stamp }).then((res) => res.status);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      await other.query("UPDATE ship_task SET construction_site = construction_site WHERE ship_symbol = $1", [SHIP]);
      await other.query("COMMIT");
      expect(await pressed).toBe(200);
    } finally {
      await other.query("ROLLBACK").catch(() => undefined);
      other.release();
    }
  });

  it("says in the read why places stay empty as the evaluation does, ranking the ships alike", async () => {
    fleet(B, C);
    for (const symbol of [B, C]) {
      const ship = world.ships.get(symbol);
      if (ship === undefined) throw new Error("no ship");
      ship.cargo.capacity = 20;
    }
    await setNumber(2);
    const app = await newApp();
    await request(app).put("/api/automation/v1/planner/knobs/scout.creditsPerRefresh").set("Authorization", bearer()).send({ value: 100_000 }).expect(200);
    clock.advance(24 * 60 * 60 * 1000);
    world.readSite();
    for (const symbol of [B, C]) {
      const ship = world.ships.get(symbol);
      if (ship !== undefined) ship.nav.waypointSymbol = BELT;
    }
    await request(app).put("/api/automation/v1/planner/knobs/credit.reserveFloor").set("Authorization", bearer()).send({ value: 1000 }).expect(200);
    world.credits = 1700;
    // The planner would scout with each: the ship at the market earns most, ranks last, and the money pays the other two.
    expect(await proposedFor(app)).toEqual([B, C]);
    expect((await project(app)).waitingFor).toBeNull();
  });
});
