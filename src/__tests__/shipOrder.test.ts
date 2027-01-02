/**
 * @file meta#518: the press, the flight and the purchase of one ship. Driven through the press route, the forced fleet
 * tick and the public read on `createApp`, against one recording stub that answers as every other service.
 */
import type { Express } from "express";
import type { Pool } from "pg";
import request from "supertest";
import { createExpressAuth } from "@v-m-pioneer-trading/clerk-client";
import type { AutopilotLifecycle } from "../autopilotLifecycle";
import type { AutopilotState } from "../autopilotState";
import { ContractRepo } from "../contractRepo";
import { createPool, migrate } from "../db";
import type { FleetScheduler } from "../scheduler";
import { autopilotRestored, createApp } from "../server";
import { startScoutTask } from "../scoutTask";
import { ShipTaskRepo } from "../shipTaskRepo";
import { forceFleetTick, stopBackgroundSchedulers } from "../testSupport/appHooks";
import { bearer, inProcessIntrospector, machineBearer, MACHINE_TOKEN } from "../testSupport/authTokens";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Recorded, type Stub } from "../testSupport/stubServers";

const NOW = new Date("2026-01-01T00:00:00Z");
const V1 = "/api/automation/v1";
const READ = `${V1}/autopilot/ship-proposal`;
const CONFIRM = `${READ}/confirm`;
const MINUTE = 60_000;
const DRONE = "SHIP_MINING_DRONE";

const waypoint = (symbol: string, type: string, x: number, traits: string[] = []) => ({ symbol, type, x, y: 0, traits: traits.map((t) => ({ symbol: t })) });

const shipAt = (symbol: string, at: string, over: { mounts?: string[]; hold?: number; status?: string; fuel?: number } = {}) => ({
  symbol,
  nav: { systemSymbol: "X1-T", waypointSymbol: at, status: over.status ?? "DOCKED", flightMode: "CRUISE", route: { arrival: NOW.toISOString() } },
  cooldown: { expiration: null },
  fuel: { current: over.fuel ?? 100, capacity: over.fuel ?? 100 },
  cargo: { units: 0, capacity: over.hold ?? 0, inventory: [] as { symbol: string; units: number }[] },
  engine: { speed: 9 },
  mounts: (over.mounts ?? []).map((m) => ({ symbol: m })),
});

const offer = (price: number) => ({
  type: DRONE,
  name: "drone",
  purchasePrice: price,
  frame: { symbol: "FRAME_DRONE", fuelCapacity: 100 },
  engine: { symbol: "ENGINE_IMPULSE_DRIVE_I", speed: 9 },
  modules: [{ symbol: "MODULE_CARGO_HOLD_I", capacity: 15 }, { symbol: "MODULE_MINERAL_PROCESSOR_I" }],
  mounts: [{ symbol: "MOUNT_MINING_LASER_I" }, { symbol: "MOUNT_SURVEYOR_I" }],
});

const NEW_SHIP = shipAt("SHIP-NEW", "X1-T-HOME", { mounts: ["MOUNT_MINING_LASER_I", "MOUNT_SURVEYOR_I"], hold: 15 });

interface Read {
  proposal: null | {
    shipType: string;
    yard: string;
    price: number;
    priceLimit: number;
    buyer: { state: string; shipSymbol: string | null; scout: boolean; flightHours: number | null };
  };
  reason: string | null;
  stamp: string;
  pressable: boolean;
  blocked: string | null;
  order: null | { state: string; reason: string | null; newPrice: number | null; newShip: string | null; buyer: string | null };
}

describe("the ship order (meta#518)", () => {
  let pool: Pool;
  let clock: FakeClock;
  let stub: Stub;
  let apps: Express[];
  let app: Express;

  let ships: ReturnType<typeof shipAt>[];
  let credits: number;
  let storedPrice: number;
  /** What the forced yard read answers: a price, no such type, or a status. */
  let yardPrice: number | null;
  let yardStatus: number;
  let yardTraits: string[];
  let purchaseStatus: number;
  let purchaseHold: Promise<void> | undefined;
  let lastReconciledAt: string | null;
  let nextReset: string;
  let replanMs: number;
  let flightMs: number;
  let extraWaypoints: unknown[];
  /** Holds the forced yard read back. */
  let yardHold: Promise<void> | undefined;

  const answer = (req: Recorded): { status: number; body: unknown; until?: Promise<void> } => {
    const [url, query] = req.url.split("?");
    const ok = (body: unknown) => ({ status: 200, body });
    for (const s of ships) if (s.nav.status === "IN_TRANSIT" && clock.now().toISOString() >= s.nav.route.arrival) s.nav.status = "IN_ORBIT";
    if (url === "/status") return ok({ state: "HEALTHY", resetDate: "2025-12-28", nextPredictedReset: nextReset });
    if (url === "/copy/ships") return ok(ships);
    if (url.startsWith("/copy/ships/")) return ok(ships.find((s) => url.endsWith(`/${s.symbol}`)));
    if (url === "/copy/agent") return ok({ credits });
    if (url === "/copy/contracts") return ok([]);
    if (url === "/copy") return ok({ lastReconciledAt, reconciling: false, startedAt: NOW.toISOString(), latestDifferenceId: 0 });
    if (url === "/systems") return ok({ data: [{ symbol: "X1-T", charted: true }] });
    if (url === "/systems/X1-T/waypoints") {
      return ok({ data: [waypoint("X1-T-HOME", "PLANET", 0, yardTraits), waypoint("X1-T-BELT", "ASTEROID_FIELD", 10), waypoint("X1-T-FAR", "PLANET", 20, ["MARKETPLACE"]), ...extraWaypoints] });
    }
    const market = { symbol: "X1-T-HOME", exchange: [{ symbol: "FUEL" }], tradeGoods: [{ symbol: "IRON_ORE", sellPrice: 10, purchasePrice: 10 }] };
    if (url === "/systems/X1-T/markets") return ok({ markets: [market] });
    if (/^\/waypoints\/[^/]+\/market$/.test(url)) return ok({ ...market, symbol: url.split("/")[2] });
    if (url === "/waypoints/X1-T-HOME/shipyard") {
      if (query !== "forceRefresh=true") return ok({ symbol: "X1-T-HOME", ships: [offer(storedPrice)] });
      if (req.headers.authorization === undefined) return { status: 401, body: {} };
      if (yardStatus !== 200) return { status: yardStatus, body: {} };
      return { status: 200, body: { symbol: "X1-T-HOME", ships: yardPrice === null ? [] : [offer(yardPrice)] }, until: yardHold };
    }
    if (url === "/ships/purchase") {
      if (purchaseStatus !== 200) return { status: purchaseStatus, body: { error: { message: "no" } }, until: purchaseHold };
      return { status: 200, body: { agent: {}, ship: { symbol: "SHIP-NEW" }, transaction: { price: yardPrice } }, until: purchaseHold };
    }
    if (/^\/ships\/[^/]+\/(orbit|dock)$/.test(url)) {
      // The copy follows, as agent-service's does.
      for (const s of ships) if (url.startsWith(`/ships/${s.symbol}/`)) s.nav.status = url.endsWith("orbit") ? "IN_ORBIT" : "DOCKED";
      return ok({ data: { nav: { status: "IN_ORBIT" } } });
    }
    const flying = ships.find((s) => url === `/ships/${s.symbol}/navigate`);
    if (flying !== undefined) {
      const { waypointSymbol } = JSON.parse(req.body) as { waypointSymbol: string };
      flying.nav = { ...flying.nav, waypointSymbol, status: "IN_TRANSIT", route: { arrival: new Date(clock.now().getTime() + flightMs).toISOString() } };
      return ok({ data: { nav: flying.nav } });
    }
    return { status: 500, body: { error: { message: "no other call is allowed" } } };
  };

  const calls = (test: (c: Recorded) => boolean) => stub.calls.filter(test);
  const purchases = () => calls((c) => c.method === "POST" && c.url === "/ships/purchase");
  const yardReads = () => calls((c) => c.url.endsWith("/shipyard?forceRefresh=true"));
  const commandsTo = (symbol: string) => calls((c) => c.method === "POST" && c.url.startsWith(`/ships/${symbol}/`));

  const build = async (on: Pool = pool): Promise<Express> => {
    const built = createApp({
      pool: on,
      clock,
      auth: createExpressAuth(inProcessIntrospector),
      authTokenSource: { getToken: () => Promise.resolve(MACHINE_TOKEN) },
      universeReset: { statusUrl: `${stub.url}/status` },
      mining: {
        agentServiceUrl: stub.url,
        fleetServiceUrl: stub.url,
        navigationServiceUrl: stub.url,
        marketServiceUrl: stub.url,
        schedulerIntervalMs: 3_600_000,
        replanIntervalMs: replanMs,
      },
    });
    apps.push(built);
    await autopilotRestored(built);
    await (built.locals.firstResetPoll as () => Promise<void>)();
    return built;
  };

  const post = (path: string, body: object = {}, auth = bearer()) => request(app).post(`${V1}${path}`).set("Authorization", auth).send(body);
  const arm = async (mode: "live" | "shadow") => { await post("/autopilot/arm", { mode }).expect(200); };
  const read = async (): Promise<Read> => (await request(app).get(READ).expect(200)).body as Read;
  const shown = async (over: Record<string, unknown> = {}) => {
    const now = await read();
    return { shipType: DRONE, yard: "X1-T-HOME", price: storedPrice, stamp: now.stamp, ...over };
  };
  const press = async (over: Record<string, unknown> = {}, auth = bearer()) =>
    await request(app).post(CONFIRM).set("Authorization", auth).send(await shown(over));
  const pressed = async () => {
    const res = await press();
    expect(res.body).toMatchObject({ order: { state: "open" } });
    expect(res.status).toBe(202);
  };
  const tick = async (ms = 5_000) => {
    clock.advance(ms);
    await forceFleetTick(app);
  };
  const order = async () => (await read()).order;
  const knob = (name: string, value: number) => pool.query("UPDATE knob SET value = $2 WHERE name = $1", [name, value]);
  const row = async (symbol: string) => new ShipTaskRepo(pool, clock).get(symbol);
  const events = async () =>
    (await pool.query<{ type: string; detail: Record<string, unknown> }>("SELECT type, detail FROM event_log WHERE type LIKE 'ship\\_purchase%' ORDER BY id")).rows;
  const state = () => (app.locals.autopilotDeps as { state: AutopilotState }).state;
  const until = async (done: () => boolean | Promise<boolean>) => {
    const giveUp = Date.now() + 3000;
    while (!(await done())) {
      if (Date.now() > giveUp) throw new Error("never got there");
      await new Promise((resolve) => setImmediate(resolve));
    }
  };

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });
  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await resetDatabase(pool);
    await knob("mine.creditsPerCyclePrior", 1000);
    await knob("travel.speedUnitsPerHourPrior", 100);
    await knob("cycle.overheadHoursPrior", 1);
    await knob("cycle.transactOverheadHoursPrior", 1);
    clock = new FakeClock(NOW);
    ships = [shipAt("PROBE-1", "X1-T-HOME", { fuel: 0 })];
    credits = 100_000;
    storedPrice = 8000;
    yardPrice = 8000;
    yardStatus = 200;
    yardTraits = ["MARKETPLACE", "SHIPYARD"];
    purchaseStatus = 200;
    purchaseHold = undefined;
    lastReconciledAt = null;
    nextReset = "2026-01-08T00:00:00Z";
    replanMs = 24 * 3_600_000;
    flightMs = 10 * MINUTE;
    extraWaypoints = [];
    yardHold = undefined;
    apps = [];
    stub = await startStub(answer);
    app = await build();
  });
  afterEach(async () => {
    for (const built of apps) {
      await request(built).post(`${V1}/autopilot/abort`).set("Authorization", bearer()).send({});
      await stopBackgroundSchedulers(built);
    }
    await stub.close();
  });

  describe.each(["shadow", "live"] as const)("in %s", (mode) => {
    it("buys nothing without a press", async () => {
      await arm(mode);
      expect((await read()).proposal).not.toBeNull();
      for (let i = 0; i < 5; i++) await tick(MINUTE);
      expect(purchases()).toEqual([]);
      expect(yardReads()).toEqual([]);
      expect(await order()).toBeNull();
    });

    it("one press buys one ship, with one forced yard read and the label of the order", async () => {
      await arm(mode);
      await pressed();
      expect(purchases()).toEqual([]); // the press itself sends nothing
      await tick();
      await tick();
      await tick();
      expect(yardReads()).toHaveLength(1);
      expect(purchases()).toHaveLength(1);
      expect(JSON.parse(purchases()[0].body)).toEqual({ shipType: DRONE, waypointSymbol: "X1-T-HOME" });
      expect(purchases()[0].headers).toMatchObject({ "x-work-kind": "ship", "x-work-cycle": "buy-1" });
      expect(await order()).toMatchObject({ state: "bought", newShip: "SHIP-NEW", newPrice: 8000 });
      expect((await events()).map((e) => e.type)).toEqual(["ship_purchase_confirmed", "ship_purchased"]);
    });

    it("the next proposal counts the new ship", async () => {
      await arm(mode);
      await pressed();
      await tick();
      ships = [...ships, NEW_SHIP];
      // The one field is the new drone's now.
      expect(await read()).toMatchObject({ proposal: null, reason: "no-free-work" });
    });

    it("flies the idle ship to the yard, then buys", async () => {
      ships = [shipAt("PROBE-1", "X1-T-FAR", { fuel: 0 })];
      await arm(mode);
      expect((await read()).proposal?.buyer).toMatchObject({ state: "goes", shipSymbol: "PROBE-1", scout: true });
      await pressed();
      await tick();
      expect(await row("PROBE-1")).toMatchObject({ taskKind: "scout", asteroidWaypoint: "X1-T-HOME" });
      expect(await order()).toMatchObject({ state: "open", buyer: "PROBE-1" });
      await tick();
      await tick();
      expect(commandsTo("PROBE-1").map((c) => c.url)).toContain("/ships/PROBE-1/navigate");
      expect(purchases()).toEqual([]);
      ships = [shipAt("PROBE-1", "X1-T-HOME", { fuel: 0 })];
      await tick();
      expect(purchases()).toHaveLength(1);
      expect((await events()).map((e) => e.type)).toEqual(["ship_purchase_confirmed", "ship_purchase_ship_sent", "ship_purchased"]);
    });

    it.each(["working", "manual"])("buys at once beside a %s ship at the yard and sends it nothing", async (how) => {
      ships = [shipAt("SHIP-1", "X1-T-HOME", { hold: 15 })];
      await new ShipTaskRepo(pool, clock).getOrCreate("SHIP-1");
      await pool.query(
        how === "manual"
          ? "UPDATE ship_task SET manual = true"
          : "UPDATE ship_task SET task_kind = 'mining', phase = 'EXTRACT', asteroid_waypoint = 'X1-T-ELSEWHERE', waiting_until = '2027-01-01'",
      );
      await arm(mode);
      await pressed();
      await tick();
      expect(purchases()).toHaveLength(1);
      expect(commandsTo("SHIP-1")).toEqual([]);
    });

    it.each(["working", "manual"])("never sends a %s ship to the yard", async (how) => {
      ships = [shipAt("SHIP-1", "X1-T-FAR", { hold: 15 })];
      await new ShipTaskRepo(pool, clock).getOrCreate("SHIP-1");
      await pool.query(
        how === "manual"
          ? "UPDATE ship_task SET manual = true"
          : "UPDATE ship_task SET task_kind = 'mining', phase = 'EXTRACT', asteroid_waypoint = 'X1-T-ELSEWHERE', waiting_until = '2027-01-01'",
      );
      await arm(mode);
      expect(await read()).toMatchObject({ pressable: false, blocked: "no-ship", proposal: { buyer: { state: "none", shipSymbol: null } } });
      const res = await press();
      expect([res.status, res.body]).toEqual([409, { error: { message: "no-ship" } }]);
    });
  });

  describe("the read", () => {
    it("shows what a press would send and what blocks it", async () => {
      expect(await read()).toMatchObject({ stamp: "0", pressable: false, blocked: "disarmed", order: null });
      await arm("shadow");
      expect(await read()).toMatchObject({
        stamp: "0",
        pressable: true,
        blocked: null,
        proposal: { priceLimit: 8800, buyer: { state: "at-yard", shipSymbol: "PROBE-1", flightHours: 0 } },
      });
      await post("/autopilot/pause").expect(200);
      expect(await read()).toMatchObject({ pressable: false, blocked: "paused" });
      await post("/autopilot/abort").expect(200);
      expect(await read()).toMatchObject({ pressable: false, blocked: "aborted" });
    });
  });

  describe("a press that is refused writes nothing", () => {
    const refused = async (code: string, over: Record<string, unknown> = {}) => {
      const res = await press(over);
      expect([res.status, res.body]).toEqual([409, { error: { message: code } }]);
      expect((await pool.query("SELECT * FROM ship_order")).rows).toEqual([]);
    };

    it("disarmed, paused and aborted", async () => {
      await refused("disarmed");
      await arm("shadow");
      await post("/autopilot/pause").expect(200);
      await refused("paused");
      await post("/autopilot/abort").expect(200);
      await refused("aborted");
    });

    it("another stamp, type or yard, and a price gone up by more than 10 %", async () => {
      await arm("shadow");
      await refused("already-sent", { stamp: "7" });
      await refused("proposal-changed", { shipType: "SHIP_PROBE" });
      await refused("proposal-changed", { yard: "X1-T-FAR" });
      await refused("price-changed", { price: 7272 });
    });

    it("only an operator, with every field", async () => {
      await arm("shadow");
      expect((await press({}, machineBearer())).status).toBe(403);
      for (const over of [{ shipType: 1 }, { yard: "" }, { price: 0 }, { price: "8000" }, { stamp: 0 }]) {
        expect((await press(over)).status).toBe(400);
      }
      expect((await pool.query("SELECT * FROM ship_order")).rows).toEqual([]);
    });

    it("a second press while the order is open", async () => {
      await arm("shadow");
      const body = await shown();
      const [a, b] = await Promise.all([1, 2].map(() => request(app).post(CONFIRM).set("Authorization", bearer()).send(body)));
      expect([a.status, b.status].sort()).toEqual([202, 409]);
      const again = await press();
      expect([again.status, again.body]).toEqual([409, { error: { message: "already-sent" } }]);
      await tick();
      expect(purchases()).toHaveLength(1);
    });
  });

  describe("judged again at the yard", () => {
    beforeEach(async () => {
      await arm("live");
    });

    it("a price 10 % above the shown one still buys", async () => {
      yardPrice = 8800;
      await pressed();
      await tick();
      expect(purchases()).toHaveLength(1);
    });

    it("one credit more buys nothing, and the read says the new price", async () => {
      yardPrice = 8801;
      await pressed();
      await tick();
      storedPrice = 8801; // navigation-service stored what it just read
      await tick();
      expect(purchases()).toEqual([]);
      expect(await read()).toMatchObject({ order: { state: "refused-price", newPrice: 8801 }, proposal: { price: 8801 }, pressable: true });
    });

    const ended = async (reason: string) => {
      await tick();
      expect(await order()).toMatchObject({ state: "ended", reason });
      expect(purchases()).toEqual([]);
      expect((await events()).at(-1)).toMatchObject({ type: "ship_purchase_ended", detail: { reason } });
    };

    it("the reserve floor", async () => {
      await pressed();
      credits = 8000 + 100;
      await knob("credit.reserveFloor", 1000);
      await ended("reserve-floor");
    });

    it("the payback limit", async () => {
      await pressed();
      await knob("ship.maxPaybackHours", 9);
      await ended("payback");
    });

    it("the reset", async () => {
      nextReset = "2026-01-01T10:00:00Z"; // 9.6 h fits
      app = await build();
      await arm("live");
      await pressed();
      clock.advance(30 * MINUTE);
      await ended("reset");
    });

    it("a yard that no longer sells the type", async () => {
      await pressed();
      yardPrice = null;
      await ended("not-sold");
    });

    it("a yard read that fails is tried again after a minute, and for two hours at most", async () => {
      yardStatus = 503;
      await pressed();
      await tick();
      await tick(30_000);
      expect(yardReads()).toHaveLength(1);
      await tick(31_000);
      expect(yardReads()).toHaveLength(2);
      expect(await order()).toMatchObject({ state: "open" });
      yardStatus = 200;
      await tick(2 * 60 * MINUTE);
      expect(await order()).toMatchObject({ state: "ended", reason: "too-old" });
      expect(purchases()).toEqual([]);
    });
  });

  describe("the order ends", () => {
    const buysNothing = async (reason: string) => {
      await tick();
      await tick();
      expect(await order()).toMatchObject({ state: "ended", reason });
      expect(purchases()).toEqual([]);
    };

    it("on abort, even after a re-arm", async () => {
      await arm("live");
      await pressed();
      await post("/autopilot/abort").expect(200);
      expect(await order()).toMatchObject({ state: "ended", reason: "interrupted" });
      await arm("live");
      await buysNothing("interrupted");
    });

    it("on a restart", async () => {
      await arm("shadow");
      await pressed();
      await stopBackgroundSchedulers(app);
      await (app.locals.autopilotDeps as { scheduler: FleetScheduler }).scheduler.stop();
      app = await build();
      expect(await order()).toMatchObject({ state: "ended", reason: "interrupted" });
      await buysNothing("interrupted");
    });

    it.each([
      ["shadow", "live"],
      ["live", "shadow"],
    ] as const)("on a change from %s to %s", async (from, to) => {
      await arm(from);
      await pressed();
      await arm(to);
      await buysNothing("interrupted");
      expect((await press()).status).toBe(202);
    });

    it("after two hours of pause", async () => {
      await arm("live");
      await pressed();
      await post("/autopilot/pause").expect(200);
      clock.advance(2 * 60 * MINUTE + 1);
      expect(await order()).toMatchObject({ state: "ended", reason: "too-old" });
      await arm("live");
      await buysNothing("too-old");
    });

    it("when the sent ship is taken by hand: one flight per order", async () => {
      ships = [shipAt("PROBE-1", "X1-T-FAR", { fuel: 0 }), shipAt("PROBE-2", "X1-T-FAR", { fuel: 0 })];
      await arm("live");
      await pressed();
      await tick();
      const sent = (await order())?.buyer ?? "";
      await post(`/autopilot/ships/${sent}/manual`).expect(200);
      await buysNothing("ship-lost");
      expect((await events()).filter((e) => e.type === "ship_purchase_ship_sent")).toHaveLength(1);
    });
  });

  describe("never a second purchase", () => {
    it("the mark is committed before the call", async () => {
      let release!: () => void;
      purchaseHold = new Promise<void>((resolve) => (release = resolve));
      await arm("live");
      await pressed();
      const running = tick();
      await until(() => purchases().length === 1);
      expect((await pool.query("SELECT state, sent_at, fleet_before FROM ship_order")).rows).toEqual([
        { state: "buying", sent_at: clock.now(), fleet_before: ["PROBE-1"] },
      ]);
      release();
      await running;
    });

    it.each([502, 504])("an answer of %d is unclear: no press and no call until a reconcile settled", async (status) => {
      purchaseStatus = status;
      await arm("live");
      await pressed();
      await tick();
      await tick(MINUTE);
      expect(purchases()).toHaveLength(1);
      expect(await read()).toMatchObject({ order: { state: "unclear" }, blocked: "outcome-pending", pressable: false });
      const blockedPress = await press();
      expect([blockedPress.status, blockedPress.body]).toEqual([409, { error: { message: "already-sent" } }]);

      // Too early to have seen it.
      lastReconciledAt = clock.now().toISOString();
      expect(await order()).toMatchObject({ state: "unclear" });

      clock.advance(5 * MINUTE);
      lastReconciledAt = clock.now().toISOString();
      expect(await order()).toMatchObject({ state: "not-bought" });
      purchaseStatus = 200;
      await pressed();
      await tick();
      expect(purchases()).toHaveLength(2);
    });

    it("an unclear purchase that did happen is told by the new ship, also while aborted", async () => {
      purchaseStatus = 504;
      await arm("live");
      await pressed();
      await tick();
      await post("/autopilot/abort").expect(200);
      clock.advance(5 * MINUTE);
      lastReconciledAt = clock.now().toISOString();
      ships = [...ships, NEW_SHIP];
      expect(await order()).toMatchObject({ state: "bought", newShip: "SHIP-NEW" });
      expect(purchases()).toHaveLength(1);
    });

    it("a refusal of the game is not unclear: a new press is taken", async () => {
      purchaseStatus = 400;
      await arm("live");
      await pressed();
      await tick();
      expect(await read()).toMatchObject({ order: { state: "refused" }, pressable: true });
    });

    it("a crash after the mark: the next process sends nothing", async () => {
      await arm("live");
      await pressed();
      // As the process would leave it: marked, the call perhaps made, no answer written.
      await pool.query("UPDATE ship_order SET state = 'buying', sent_at = $1, fleet_before = ARRAY['PROBE-1']", [clock.now()]);
      await stopBackgroundSchedulers(app);
      await (app.locals.autopilotDeps as { scheduler: FleetScheduler }).scheduler.stop();
      app = await build();
      await arm("live");
      await tick();
      await tick(MINUTE);
      expect(purchases()).toEqual([]);
      expect(await read()).toMatchObject({ blocked: "outcome-pending", pressable: false });
      expect((await press()).status).toBe(409);
    });

    /** Runs `then` once the mark is written and before the tick goes on, and checks that nothing is sent. */
    const between = async (then: () => Promise<void>) => {
      let hooked = false;
      const original = pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>;
      const hooking = new Proxy(pool, {
        get(target, prop, receiver) {
          if (prop !== "query") return Reflect.get(target, prop, receiver) as unknown;
          return async (...args: unknown[]) => {
            const result = await original(...args);
            if (!hooked && String(args[0]).includes("SET state = 'buying'")) {
              hooked = true;
              await then();
            }
            return result;
          };
        },
      });
      app = await build(hooking);
      await arm("live");
      await pressed();
      await tick();
      expect(hooked).toBe(true);
      expect(purchases()).toEqual([]);
      expect((await pool.query("SELECT state, reason FROM ship_order")).rows).toEqual([{ state: "ended", reason: "interrupted" }]);
    };

    it("Live armed again over Live between the mark and the call", async () => {
      await between(async () => {
        await arm("live");
      });
    });

    it("abort between the mark and the call", async () => {
      let done: Promise<unknown> | undefined;
      await between(async () => {
        done = post("/autopilot/abort").then((r) => r.status);
        await until(() => state().getStatus() === "aborted");
      });
      await done;
    });

    it("pause between the mark and the call", async () => {
      let done: Promise<unknown> | undefined;
      await between(async () => {
        done = post("/autopilot/pause").then((r) => r.status);
        await until(() => state().getStatus() === "paused");
      });
      await done;
    });

    it("a switch to shadow between the mark and the call", async () => {
      await between(() => arm("shadow"));
    });

    it("a shutdown between the mark and the call", async () => {
      let done: Promise<void> | undefined;
      await between(() => {
        done = (app.locals.autopilotDeps as { scheduler: FleetScheduler }).scheduler.stop();
        return Promise.resolve();
      });
      await done;
    });

    it("an unclear order holds its price limit back from everything else that spends", async () => {
      const contracts = new ContractRepo(pool, clock);
      await arm("live");
      await pressed();
      expect(await contracts.committedSpend([])).toBe(0);
      purchaseStatus = 504;
      await tick();
      expect(await contracts.committedSpend([])).toBe(8800);
      clock.advance(5 * MINUTE);
      lastReconciledAt = clock.now().toISOString();
      await order();
      expect(await contracts.committedSpend([])).toBe(0);
    });
  });

  describe("the scout's yard read", () => {
    const scoutTo = async (target: string) => {
      ships = [shipAt("PROBE-1", target, { fuel: 0 })];
      const tasks = new ShipTaskRepo(pool, clock);
      const task = await tasks.getOrCreate("PROBE-1");
      await tasks.save(startScoutTask(task, target));
      await arm("live");
      for (let i = 0; i < 3; i++) await tick();
    };

    it("reads the yard once at a waypoint with one", async () => {
      await scoutTo("X1-T-HOME");
      expect(yardReads()).toHaveLength(1);
    });

    it("reads none without the trait", async () => {
      yardTraits = ["MARKETPLACE"];
      await scoutTo("X1-T-HOME");
      expect(yardReads()).toEqual([]);
    });

    it("reads only the yard where there is no market", async () => {
      yardTraits = ["SHIPYARD"];
      await scoutTo("X1-T-HOME");
      expect(yardReads()).toHaveLength(1);
      expect(calls((c) => c.url.startsWith("/waypoints/X1-T-HOME/market"))).toEqual([]);
    });

    it("a yard that cannot be read does not hold the scout", async () => {
      yardStatus = 503;
      await scoutTo("X1-T-HOME");
      expect(await row("PROBE-1")).not.toMatchObject({ phase: "SCOUT_REFRESH" });
    });
  });

  it.each(["", "unclear"])("a Live tick keeps the floor for an order still %s: no task on credits that may be gone", async (state) => {
    // The floor is one credit above what is left beside the order's limit of 8800.
    await knob("credit.reserveFloor", 91_201);
    ships = [{ ...NEW_SHIP, symbol: "SHIP-1" }];
    if (state !== "") {
      await pool.query(
        "INSERT INTO ship_order (id, stamp, state, ship_type, yard, shown_price, asked_at, sent_at, fleet_before) VALUES (1, 1, $1, $2, 'X1-T-HOME', 8000, $3, $3, '{SHIP-1}')",
        [state, DRONE, NOW]
      );
    }
    await arm("live");
    await tick();
    await tick();
    expect((await row("SHIP-1"))?.asteroidWaypoint ?? null).toBe(state === "" ? "X1-T-BELT" : null);
  });

  /** Runs `first` right before the tick's mark. */
  const beforeMark = async (first: () => Promise<unknown>) => {
    const original = pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>;
    let hooked = false;
    app = await build(
      new Proxy(pool, {
        get(target, prop, receiver) {
          if (prop !== "query") return Reflect.get(target, prop, receiver) as unknown;
          return async (...args: unknown[]) => {
            if (!hooked && String(args[0]).includes("SET state = 'buying'")) {
              hooked = true;
              await first();
            }
            return await original(...args);
          };
        },
      })
    );
    await arm("live");
    await pressed();
    await tick();
    expect(hooked).toBe(true);
  };

  it("marks only an order that is still open", async () => {
    await beforeMark(() => pool.query("UPDATE ship_order SET state = 'ended', reason = 'too-old'"));
    expect(purchases()).toEqual([]);
    expect((await pool.query("SELECT state FROM ship_order")).rows).toEqual([{ state: "ended" }]);
  });

  const reset = () => pool.query("UPDATE universe_reset SET reset_date = '2026-01-01', tasks_due = true, seen_at = $1", [clock.now()]);

  it("a universe reset seen between the yard read and the mark buys nothing", async () => {
    await beforeMark(async () => {
      clock.advance(1_000);
      await reset();
    });
    expect(purchases()).toEqual([]);
  });

  it.each(["live", "shadow"] as const)("%s: a universe reset ends the open order, and nothing is bought after it", async (mode) => {
    yardStatus = 503;
    await arm(mode);
    await pressed();
    await tick();
    clock.advance(MINUTE);
    await reset();
    yardStatus = 200;
    await tick(MINUTE);
    await tick(MINUTE);
    expect(await order()).toMatchObject({ state: "ended", reason: "interrupted" });
    expect(purchases()).toEqual([]);
    expect((await events()).map((e) => e.type)).toEqual(["ship_purchase_confirmed", "ship_purchase_ended"]);
  });

  it("does not mark once the dispatch lock is lost during the yard read", async () => {
    let release: () => void = () => undefined;
    yardHold = new Promise<void>((r) => (release = r));
    await arm("live");
    await pressed();
    clock.advance(5_000);
    const running = forceFleetTick(app);
    await until(() => yardReads().length === 1);
    await pool.query("SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND pid <> pg_backend_pid()");
    release();
    await running;
    expect(purchases()).toEqual([]);
    expect((await order())?.state).toBe("open");
  });

  it("a price named above the stored one raises no limit", async () => {
    await arm("live");
    expect((await press({ price: 9000 })).status).toBe(202);
    yardPrice = 8801;
    await tick();
    expect(await order()).toMatchObject({ state: "refused-price", shownPrice: 8000, newPrice: 8801 });
    expect(purchases()).toEqual([]);
  });

  it.each([
    ["another press has taken the turn", "INSERT INTO ship_order (id, stamp, state, ship_type, yard, shown_price, asked_at) VALUES (1, 1, 'ended', 'SHIP_PROBE', 'X1-T-HOME', 1, now())"],
    ["the last order has gone unclear", "UPDATE ship_order SET state = 'unclear', sent_at = '2099-01-01'"],
    ["the last order is buying", "UPDATE ship_order SET state = 'buying', sent_at = '2099-01-01'"],
  ])("a press writes nothing where, between its read and its write, %s", async (_name, change) => {
    await arm("shadow");
    if (change.startsWith("UPDATE")) {
      await pool.query("INSERT INTO ship_order (id, stamp, state, ship_type, yard, shown_price, asked_at) VALUES (1, 1, 'ended', 'SHIP_PROBE', 'X1-T-HOME', 1, now())");
    }
    const { lifecycle } = app.locals.autopilotDeps as { lifecycle: AutopilotLifecycle };
    const original = lifecycle.exclusive.bind(lifecycle);
    jest.spyOn(lifecycle, "exclusive").mockImplementationOnce(async (fn) => {
      await pool.query(change);
      return await original(fn);
    });
    const res = await press();
    expect([res.status, res.body]).toEqual([409, { error: { message: "already-sent" } }]);
    expect((await events())).toEqual([]);
  });

  it("refuses a second press at once while one is under way", async () => {
    await arm("live");
    const body = await shown();
    const confirm = () => request(app).post(CONFIRM).set("Authorization", bearer()).send(body);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const lifecycle = (app.locals.autopilotDeps as { lifecycle: AutopilotLifecycle }).lifecycle;
    void lifecycle.exclusive(() => held);
    const first = confirm().then((r) => r.status);
    const second = await confirm().timeout(2000);
    release();
    expect([second.status, second.body]).toEqual([409, { error: { message: "busy" } }]);
    expect(await first).toBe(202);
    const again = await press();
    expect(again.body).toEqual({ error: { message: "already-sent" } });
  });

  it("an abort takes effect when many presses arrive during a slow tick", async () => {
    const tasks = new ShipTaskRepo(pool, clock);
    await tasks.save({ ...startScoutTask(await tasks.getOrCreate("PROBE-1"), "X1-T-HOME") });
    await arm("live");
    let free!: () => void;
    yardHold = new Promise<void>((r) => (free = r));
    // The tick stays out on the scout's forced yard read.
    const ticks: Promise<unknown>[] = [];
    for (let i = 0; i < 6 && yardReads().length === 0; i++) {
      clock.advance(5_000);
      const t = forceFleetTick(app);
      ticks.push(t.catch(() => undefined));
      await Promise.race([t, new Promise((r) => setTimeout(r, 400))]);
    }
    expect(yardReads()).toHaveLength(1);
    const body = await shown();
    const presses = Array.from({ length: 25 }, () => request(app).post(CONFIRM).set("Authorization", bearer()).send(body).then((r) => r.status, () => 0));
    await new Promise((r) => setTimeout(r, 80));
    const abort = post("/autopilot/abort").then((r) => r.status);
    await new Promise((r) => setTimeout(r, 1500));
    free();
    const end = await Promise.race([abort, new Promise((r) => { setTimeout(() => { r("stuck"); }, 10_000); })]);
    if (end === "stuck") {
      // Frees the wedged pool, so the rest of the suite can run.
      const other = createPool(databaseUrl());
      await other.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()");
      await other.end();
    }
    expect(end).toBe(200);
    await Promise.all([...ticks, ...presses]);
  }, 40_000);

  it("the next contract's detour does not take the ship that waits at the yard", async () => {
    extraWaypoints = [{ ...waypoint("X1-T-FAC", "PLANET", 5, ["MARKETPLACE"]), faction: { symbol: "COSMIC" } }];
    app = await build();
    yardStatus = 503;
    await arm("live");
    await pressed();
    for (let i = 0; i < 3; i++) await tick(MINUTE);
    expect(await order()).toMatchObject({ state: "open" });
    expect(commandsTo("PROBE-1")).toEqual([]);
    expect((await row("PROBE-1"))?.asteroidWaypoint ?? null).toBeNull();
  });

  it("an abort takes effect while a press waits for the database", async () => {
    await arm("live");
    const body = await shown();
    const other = createPool(databaseUrl());
    const holder = await other.connect();
    try {
      await holder.query("BEGIN; LOCK TABLE ship_order IN SHARE MODE"); // reads pass, a write waits
      const pressing = request(app).post(CONFIRM).set("Authorization", bearer()).send(body).then((r) => r.status);
      await new Promise((r) => setTimeout(r, 300));
      const started = Date.now();
      const aborting = post("/autopilot/abort").then((r) => r.status);
      while (state().getStatus() !== "aborted" && Date.now() - started < 4_000) await new Promise((r) => setTimeout(r, 20));
      expect(Date.now() - started).toBeLessThan(2_000);
      expect([await pressing, await aborting]).toEqual([503, 200]);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
      await other.end();
    }
    expect(await order()).toBeNull();
  }, 20_000);

  it("a copy without a single ship settles nothing", async () => {
    purchaseStatus = 504;
    await arm("live");
    await pressed();
    await tick();
    clock.advance(10 * MINUTE);
    lastReconciledAt = clock.now().toISOString();
    ships = [];
    expect((await order())?.state).toBe("unclear");
  });

  const scouting = () => knob("scout.creditsPerRefresh", 50);

  it("live: an idle ship stays at the yard through replans while the yard is not read", async () => {
    replanMs = MINUTE / 2;
    app = await build();
    await scouting();
    yardStatus = 503;
    await arm("live");
    await pressed();
    for (let i = 0; i < 16; i++) {
      if (i === 3) yardStatus = 200;
      await tick(15_000);
    }
    expect(purchases()).toHaveLength(1);
  });

  it("live: a replan does not take the sent ship away from the yard", async () => {
    replanMs = MINUTE / 2;
    flightMs = MINUTE;
    app = await build();
    await scouting();
    ships = [shipAt("PROBE-1", "X1-T-FAR", { fuel: 0 })];
    yardStatus = 503;
    await arm("live");
    await pressed();
    for (let i = 0; i < 40; i++) {
      if (i === 20) yardStatus = 200;
      await tick(10_000);
    }
    expect((await events()).map((e) => e.type)).toEqual(["ship_purchase_confirmed", "ship_purchase_ship_sent", "ship_purchased"]);
  });

  const second = () => {
    extraWaypoints = [waypoint("X1-T-BELT2", "ASTEROID_FIELD", 12), waypoint("X1-T-MID", "PLANET", 5, ["MARKETPLACE"]), waypoint("X1-T-BELT3", "ASTEROID_FIELD", 14)];
  };
  const flights = () => calls((c) => c.url.endsWith("/navigate")).map((c) => (JSON.parse(c.body) as { waypointSymbol: string }).waypointSymbol);

  it("live: a busy scout finishes its stop, then goes to the yard", async () => {
    await scouting();
    second();
    ships = [shipAt("PROBE-1", "X1-T-FAR", { fuel: 0 })];
    const tasks = new ShipTaskRepo(pool, clock);
    await tasks.save(startScoutTask(await tasks.getOrCreate("PROBE-1"), "X1-T-MID"));
    await arm("live");
    for (let i = 0; i < 3; i++) await tick();
    expect((await read()).proposal?.buyer).toMatchObject({ state: "after-its-stop", shipSymbol: "PROBE-1", scout: true });
    await pressed();
    for (let i = 0; i < 24 && purchases().length === 0; i++) await tick(2 * MINUTE);
    expect(flights()).toEqual(["X1-T-MID", "X1-T-HOME"]);
    expect(purchases()).toHaveLength(1);
  });

  it("a far scout goes before a free miner near the yard", async () => {
    second();
    ships = [shipAt("A-IDLE", "X1-T-MID", { mounts: ["MOUNT_MINING_LASER_I", "MOUNT_SURVEYOR_I"], hold: 15 }), shipAt("PROBE-9", "X1-T-FAR", { fuel: 0 })];
    await arm("shadow");
    expect((await read()).proposal?.buyer).toMatchObject({ state: "goes", shipSymbol: "PROBE-9" });
    await pressed();
    await tick();
    expect(await order()).toMatchObject({ buyer: "PROBE-9" });
  });

  it("over several hours, one order costs one yard read and one purchase", async () => {
    await arm("shadow");
    // An hour with no press.
    for (let i = 0; i < 60; i++) await tick(MINUTE);
    await pressed();
    // Three hours after it, read every tick as an open card would.
    for (let i = 0; i < 180; i++) {
      await tick(MINUTE);
      await read();
    }
    const gameCalls = calls((c) => c.method === "POST" || c.url.includes("forceRefresh=true")).map((c) => `${c.method} ${c.url}`);
    expect(gameCalls).toEqual(["GET /waypoints/X1-T-HOME/shipyard?forceRefresh=true", "POST /ships/purchase"]);
  }, 60_000);
});
