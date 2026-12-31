/**
 * @file meta#511: the autopilot asks for a new contract when the game holds none. Driven through the forced tick and
 * HTTP on `createApp`, against one recording stub that answers as agent-, fleet- and navigation-service.
 *
 * Every "no request" case ends by lifting what blocks it and asserting the one request, so it cannot pass because
 * nothing ran at all.
 */
import type { Express } from "express";
import type { Pool } from "pg";
import request from "supertest";
import { autopilotRestored } from "../server";
import type { ConfirmedCycles } from "../confirmedCycles";
import { startConfirmedCycle } from "../confirmedCycles";
import { createPool, migrate } from "../db";
import { forceFleetTick, stopBackgroundSchedulers } from "../testSupport/appHooks";
import { bearer, machineBearer } from "../testSupport/authTokens";
import { startMiningTask } from "../miningTask";
import { startScoutTask } from "../scoutTask";
import { ShipTaskRepo } from "../shipTaskRepo";
import { createTestApp } from "../testSupport/createTestApp";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { makeFlakyPool } from "../testSupport/flakyPool";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Recorded, type Stub } from "../testSupport/stubServers";
import { withTransaction } from "../transaction";

const T0 = new Date("2026-01-01T00:00:00Z");
const V1 = "/api/automation/v1";
const OFFER = "cm-next-1";
const MINUTE = 60_000;
const NEGOTIATE = /^\/ships\/([^/]+)\/negotiate\/contract$/;

const shipAt = (symbol: string, waypointSymbol: string, status = "DOCKED") => ({
  symbol,
  nav: { systemSymbol: waypointSymbol.split("-").slice(0, 2).join("-"), waypointSymbol, status, flightMode: "CRUISE", route: { arrival: "2027-01-01T00:00:00Z" } },
  cooldown: { expiration: null },
  fuel: { current: 100, capacity: 100 },
  cargo: { units: 0, capacity: 40, inventory: [] as { symbol: string; units: number }[] },
});

const contractOf = (id: string, over: { accepted?: boolean; fulfilled?: boolean; deadline?: string; acceptBy?: string } = {}) => ({
  id,
  factionSymbol: "COSMIC",
  type: "PROCUREMENT",
  terms: {
    deadline: over.deadline ?? "2026-06-01T00:00:00Z",
    payment: { onAccepted: 100, onFulfilled: 900 },
    deliver: [{ tradeSymbol: "IRON_ORE", destinationSymbol: "X1-A-ROCK", unitsRequired: 10, unitsFulfilled: 0 }],
  },
  accepted: over.accepted ?? false,
  fulfilled: over.fulfilled ?? false,
  expiration: "2026-06-01T00:00:00Z",
  deadlineToAccept: over.acceptBy ?? "2026-01-02T00:00:00Z",
});

interface Game {
  ships: ReturnType<typeof shipAt>[];
  contracts: ReturnType<typeof contractOf>[];
  /** Status the stored contracts answer; 200 serves the list. */
  contractsStatus: number;
  /** What a negotiate answers: `offer` makes one, `lost-copy` makes one the stored list never shows. */
  negotiate: "offer" | "lost-copy" | number;
  lastReconciledAt: string | null;
  /** Held answers, by url. */
  holds: Map<string, Promise<void>>;
  /** navigation-service's stored waypoints answer this status. */
  waypointsStatus: number;
  /** The faction waypoints sell something, so a ship can be sent there to scout. */
  markets: boolean;
  /** Markets answer with prices. */
  priced: boolean;
  /** Systems without a faction waypoint. */
  bare: string[];
}

describe("ask for a contract when the game holds none (meta#511)", () => {
  let pool: Pool;
  let clock: FakeClock;
  let game: Game;
  let stub: Stub;
  let app: Express;
  const releases: (() => void)[] = [];

  const answer = (req: Recorded): { status: number; body: unknown; until?: Promise<void> } => {
    const url = req.url.split("?")[0];
    const until = game.holds.get(url);
    game.holds.delete(url);
    const ok = (body: unknown) => ({ status: 200, body, until });
    if (url === "/copy/ships") return ok(game.ships);
    if (url.startsWith("/copy/ships/")) return ok(game.ships.find((s) => url.endsWith(`/${s.symbol}`)));
    if (url === "/copy/agent") return ok({ credits: 1_000_000 });
    if (url === "/copy/contracts") {
      return game.contractsStatus === 200 ? ok(game.contracts) : { status: game.contractsStatus, body: { error: { message: "no" } }, until };
    }
    if (url === "/copy") return ok({ lastReconciledAt: game.lastReconciledAt, reconciling: false, startedAt: T0.toISOString(), latestDifferenceId: 0 });
    if (url === "/systems") return ok({ data: [{ symbol: "X1-A", charted: true }, { symbol: "X1-B", charted: true }] });
    const system = /^\/systems\/([^/]+)\/waypoints$/.exec(url)?.[1];
    if (system !== undefined) {
      if (game.waypointsStatus !== 200) return { status: game.waypointsStatus, body: {}, until };
      const traits = game.markets ? [{ symbol: "MARKETPLACE" }] : [];
      const faction = game.bare.includes(system) ? undefined : { symbol: "COSMIC" };
      return ok({
        data: [
          { symbol: `${system}-HQ`, type: "PLANET", x: 0, y: 0, traits, faction },
          { symbol: `${system}-GATE`, type: "PLANET", x: 5, y: 0, traits, faction },
          { symbol: `${system}-ROCK`, type: "PLANET", x: 9, y: 0, traits: [] },
          { symbol: `${system}-FAR`, type: "PLANET", x: 30, y: 0, traits: [] },
        ],
      });
    }
    const marketOf = (symbol: string) => ({ symbol, tradeGoods: [{ symbol: "FOOD", sellPrice: 1, purchasePrice: 2 }] });
    const market = /^\/waypoints\/([^/]+)\/market$/.exec(url)?.[1];
    if (market !== undefined && game.priced) return ok(marketOf(market));
    const listed = /^\/systems\/([^/]+)\/markets$/.exec(url)?.[1];
    if (listed !== undefined) return ok({ markets: game.priced ? [`${listed}-HQ`, `${listed}-GATE`].map(marketOf) : [] });
    if (/^\/ships\/[^/]+\/orbit$/.test(url)) return ok({ data: { nav: { status: "IN_ORBIT" } } });
    if (NEGOTIATE.test(url)) {
      if (typeof game.negotiate === "number") return { status: game.negotiate, body: { error: { message: "refused" } }, until };
      const offer = contractOf(`${OFFER}-${String(negotiations().length)}`, { acceptBy: new Date(clock.now().getTime() + 24 * 60 * MINUTE).toISOString() });
      if (game.negotiate === "offer") game.contracts.push(offer);
      return { status: 201, body: { data: { contract: offer } }, until };
    }
    return { status: 404, body: { error: "not found" }, until };
  };

  const negotiations = () => stub.calls.filter((c) => c.method === "POST" && NEGOTIATE.test(c.url));
  const askedBy = () => negotiations().map((c) => NEGOTIATE.exec(c.url)?.[1]);
  const accepts = () => stub.calls.filter((c) => c.method === "POST" && c.url.endsWith("/accept"));

  const build = (on: Pool = pool): Express =>
    createTestApp(on, clock, {
      navigationServiceUrl: stub.url,
      marketServiceUrl: stub.url,
      agentServiceUrl: stub.url,
      fleetServiceUrl: stub.url,
      schedulerIntervalMs: 3_600_000,
      replanIntervalMs: 24 * 3_600_000,
    });

  const post = (path: string, body: object = {}, auth = bearer()) => request(app).post(`${V1}${path}`).set("Authorization", auth).send(body);
  const arm = async (mode: "live" | "shadow" = "live") => { await post("/autopilot/arm", { mode }).expect(200); };
  const read = async () => {
    const res = await request(app).get(`${V1}/autopilot/contracts`).expect(200);
    return (res.body as { nextContract: Record<string, unknown> }).nextContract;
  };
  /** A tick the module judges in: it looks once per 30 s. */
  const tick = async (ms = 31_000) => {
    clock.advance(ms);
    await forceFleetTick(app);
  };
  const press = async (over: Record<string, unknown> = {}) => {
    const next = await read();
    return await post("/autopilot/contracts/negotiate", { shipSymbol: next.shipSymbol, stamp: next.stamp, ...over });
  };
  const events = async (): Promise<{ type: string; detail: Record<string, unknown> }[]> =>
    (await pool.query<{ type: string; detail: Record<string, unknown> }>("SELECT type, detail FROM event_log WHERE type LIKE 'negotiation%' ORDER BY id")).rows;
  const eventTypes = async () => (await events()).map((e) => e.type);
  const setWeight = async (value: number) => { await pool.query("UPDATE knob SET value = $1 WHERE name = 'contract.taskWeight'", [value]); };
  const ourRow = async (id: string, status: string) => {
    await pool.query(
      `INSERT INTO contract (contract_id, trade_symbol, destination_waypoint, units_required, total_payment, status, expected_profit, cycle_hours, evaluated_at)
       VALUES ($1, 'IRON_ORE', 'X1-A-ROCK', 10, 1000, $2, 0, 1, $3)`,
      [id, status, clock.now()]
    );
  };
  /** Holds the next answer for `url`; returns the release. */
  const hold = (url: string): (() => void) => {
    let release!: () => void;
    game.holds.set(url, new Promise<void>((resolve) => (release = resolve)));
    releases.push(release);
    return release;
  };
  const until = async (done: () => boolean | Promise<boolean>) => {
    const giveUp = Date.now() + 3000;
    while (!(await done())) {
      if (Date.now() > giveUp) throw new Error("never got there");
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  const reached = (url: string) => until(() => stub.calls.some((c) => c.url === url));
  const sent = () => until(() => negotiations().length > 0);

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
    game = {
      ships: [shipAt("SHIP-1", "X1-A-HQ")],
      contracts: [],
      contractsStatus: 200,
      negotiate: "offer",
      lastReconciledAt: null,
      holds: new Map(),
      waypointsStatus: 200,
      markets: false,
      priced: false,
      bare: [],
    };
    stub = await startStub(answer);
    app = build();
  });
  afterEach(async () => {
    releases.splice(0).forEach((release) => { release(); });
    await stopBackgroundSchedulers(app);
    await post("/autopilot/abort");
    await stub.close();
  });

  describe("Live", () => {
    it.each(["DOCKED", "IN_ORBIT"])("sends one request with a ship %s at a faction waypoint", async (status) => {
      game.ships = [shipAt("SHIP-1", "X1-A-HQ", status)];
      await arm();
      await tick();
      expect(askedBy()).toEqual(["SHIP-1"]);
      expect(negotiations()[0].headers["x-work-kind"]).toBe("contract");
      expect(negotiations()[0].headers["x-work-cycle"]).toBe("negotiate-1");
      await tick();
      await tick();
      expect(askedBy()).toEqual(["SHIP-1"]);
    });

    it("asks with a ship in the middle of a task and leaves its task as it was", async () => {
      await pool.query(
        `INSERT INTO ship_task (ship_symbol, phase, task_kind, asteroid_waypoint, waiting_until, updated_at)
         VALUES ('SHIP-1', 'EXTRACT', 'mining', 'X1-A-ROCK', '2027-01-01T00:00:00Z', $1)`,
        [clock.now()]
      );
      const row = async () => (await pool.query<Record<string, unknown>>("SELECT * FROM ship_task")).rows;
      const before = await row();
      await arm();
      await tick();
      expect(askedBy()).toEqual(["SHIP-1"]);
      expect(await row()).toEqual(before);
    });

    it("logs one sent and one offered event", async () => {
      await arm();
      await tick();
      expect(await events()).toEqual([
        { type: "negotiation_sent", detail: { shipSymbol: "SHIP-1", waypoint: "X1-A-HQ", by: "autopilot" } },
        { type: "negotiation_offered", detail: { shipSymbol: "SHIP-1", contractId: `${OFFER}-1` } },
      ]);
    });

    it("goes on with the walk when this part fails", async () => {
      game.contractsStatus = 500;
      await arm();
      await tick();
      expect((await pool.query("SELECT ship_symbol FROM ship_task")).rows).toEqual([{ ship_symbol: "SHIP-1" }]);
      expect(negotiations()).toHaveLength(0);
    });
  });

  describe("no request", () => {
    const thenOne = async (lift: () => unknown) => {
      await tick();
      await tick();
      expect(negotiations()).toHaveLength(0);
      await lift();
      await tick();
      expect(negotiations()).toHaveLength(1);
    };

    it("while a contract is running", async () => {
      game.contracts = [contractOf("cm-run", { accepted: true })];
      await arm();
      expect(await read()).toMatchObject({ state: "running", until: "2026-06-01T00:00:00Z", pressable: false });
      await thenOne(() => { game.contracts[0].fulfilled = true; });
    });

    it("while an offer is open", async () => {
      game.contracts = [contractOf("cm-offer")];
      await ourRow("cm-offer", "declined");
      await arm();
      expect(await read()).toMatchObject({ state: "offered", until: "2026-01-02T00:00:00Z" });
      await thenOne(() => { clock.advance(48 * 60 * MINUTE); });
      expect(accepts()).toHaveLength(0);
    });

    it("with contract.taskWeight 0", async () => {
      await setWeight(0);
      await arm();
      expect(await read()).toMatchObject({ state: "off", reason: "contracts-off" });
      await thenOne(() => setWeight(1));
    });

    it("while paused, aborted or disarmed", async () => {
      expect(await read()).toMatchObject({ state: "off", reason: "disarmed" });
      await arm();
      await post("/autopilot/pause").expect(200);
      expect(await read()).toMatchObject({ state: "off", reason: "paused" });
      await tick();
      await post("/autopilot/abort").expect(200);
      expect(await read()).toMatchObject({ state: "off", reason: "aborted" });
      expect(negotiations()).toHaveLength(0);
      await arm();
      await tick();
      expect(negotiations()).toHaveLength(1);
    });

    it("in Shadow without a press", async () => {
      await arm("shadow");
      await thenOne(() => arm("live"));
    });

    it.each([500, 503])("while the stored contracts answer %d", async (status) => {
      game.contractsStatus = status;
      await arm();
      expect(await read().catch(() => null)).toBeNull();
      await thenOne(() => { game.contractsStatus = 200; });
    });

    it("while every ship is manual or in flight", async () => {
      game.ships = [shipAt("SHIP-1", "X1-A-HQ"), shipAt("SHIP-2", "X1-A-HQ", "IN_TRANSIT")];
      await arm();
      await post("/autopilot/ships/SHIP-1/manual").expect(200);
      expect(await read()).toMatchObject({ state: "waiting-for-ship", reason: "no-free-ship", shipSymbol: null, pressable: false });
      await thenOne(() => post("/autopilot/ships/SHIP-1/autopilot"));
    });

    it("while no ship is at a faction waypoint, and catches one on the very next tick", async () => {
      game.ships = [shipAt("SHIP-1", "X1-A-ROCK")];
      await arm();
      await tick();
      expect(negotiations()).toHaveLength(0);
      game.ships = [shipAt("SHIP-1", "X1-A-HQ")];
      await tick(1000);
      expect(negotiations()).toHaveLength(1);
    });

    it.each([
      ["a copy that missed the accept", { acceptBy: "2026-01-02T00:00:00Z" }, "accepted"],
      ["an offer past its accept deadline that we accepted", { acceptBy: "2025-12-31T00:00:00Z" }, "assigned"],
    ])("for %s", async (_name, over, status) => {
      game.contracts = [contractOf("cm-lag", over)];
      await ourRow("cm-lag", status);
      await arm();
      expect(await read()).toMatchObject({ state: "running" });
      await thenOne(() => { game.contracts = []; });
    });

    it("for a fulfilled contract the copy still shows running", async () => {
      game.contracts = [contractOf("cm-lag", { accepted: true })];
      await ourRow("cm-lag", "fulfilled");
      await arm();
      await thenOne(() => { game.contracts[0].fulfilled = true; });
    });

    it("for a date that cannot be read", async () => {
      game.contracts = [contractOf("cm-odd", { acceptBy: "soon" })];
      await arm();
      await thenOne(() => { game.contracts = []; });
    });

    it("but a row of an earlier universe in our table does not hold the place", async () => {
      await ourRow("cm-old-universe", "accepted");
      await arm();
      await tick();
      expect(negotiations()).toHaveLength(1);
    });
  });

  describe("after a request", () => {
    const restart = async (mode: "live" | "shadow" = "live") => {
      await stopBackgroundSchedulers(app);
      // Releases the dispatch lock, or the new app only stands by.
      await post("/autopilot/abort").expect(200);
      app = build();
      await arm(mode);
    };

    it.each([false, true])("that was refused, waits 5 minutes (restart: %s), with no reconcile", async (restarted) => {
      game.negotiate = 400;
      await arm();
      await tick();
      expect(negotiations()).toHaveLength(1);
      expect((await events()).map((e) => [e.type, e.detail.failureKind])).toEqual([
        ["negotiation_sent", undefined],
        ["negotiation_refused", "rejected"],
      ]);
      expect(await read()).toMatchObject({ state: "waiting-after-request", reason: "refused", until: new Date(clock.now().getTime() + 5 * MINUTE).toISOString() });
      if (restarted) await restart();
      game.negotiate = "offer";
      await tick(4 * MINUTE);
      expect(negotiations()).toHaveLength(1);
      await tick(MINUTE);
      expect(negotiations()).toHaveLength(2);
    });

    it.each([
      ["whose outcome is unclear", 503 as const, "outcome-unknown", "negotiation_unclear"],
      ["whose offer the stored list lacks", "lost-copy" as const, "offer-not-stored", "negotiation_offered"],
    ])("%s, waits 5 minutes and a reconcile 135 s after it", async (_name, outcome, reason, event) => {
      game.negotiate = outcome;
      await arm();
      await tick();
      expect(await eventTypes()).toContain(event);
      expect(await read()).toMatchObject({ state: "waiting-after-request", reason });
      const asked = clock.now().getTime();
      // A reconcile settled too soon after the request proves nothing.
      game.lastReconciledAt = new Date(asked + 135_000).toISOString();
      await tick(6 * MINUTE);
      expect(negotiations()).toHaveLength(1);
      expect(await read()).toMatchObject({ state: "waiting-after-request", reason, until: null });
      await restart();
      await tick();
      expect(negotiations()).toHaveLength(1);
      game.negotiate = "offer";
      game.lastReconciledAt = new Date(asked + 136_000).toISOString();
      await tick();
      expect(negotiations()).toHaveLength(2);
    });

    it("that the reconcile settled early, still waits the 5 minutes", async () => {
      game.negotiate = 503;
      await arm();
      await tick();
      game.lastReconciledAt = new Date(clock.now().getTime() + 136_000).toISOString();
      game.negotiate = "offer";
      await tick(4 * MINUTE);
      expect(negotiations()).toHaveLength(1);
      await tick(MINUTE);
      expect(negotiations()).toHaveLength(2);
    });

    it("that brought an offer, reads it as offered right away", async () => {
      await arm("shadow");
      await (await press()).body;
      expect(await read()).toMatchObject({ state: "offered" });
    });

    it("that timed out but whose offer arrived, reads it as offered", async () => {
      game.negotiate = 503;
      await arm();
      await tick();
      game.contracts = [contractOf("cm-arrived")];
      expect(await read()).toMatchObject({ state: "offered" });
    });

    it("sends nothing when the turn cannot be written", async () => {
      const flaky = makeFlakyPool(pool, (sql) => sql.includes("INSERT INTO contract_request"));
      app = build(flaky);
      await arm();
      await tick();
      expect(negotiations()).toHaveLength(0);
      await tick();
      expect(negotiations()).toHaveLength(1);
    });
  });

  describe("which ship", () => {
    const chosen = async () => (await read()).shipSymbol;

    it("takes the system of the first ship that may take contracts, then docked, then by symbol", async () => {
      // SHIP-1 may not (pinned to mining), so SHIP-2's system X1-B goes first.
      game.ships = [
        shipAt("SHIP-1", "X1-A-HQ"),
        shipAt("SHIP-2", "X1-B-ROCK"),
        shipAt("SHIP-3", "X1-B-HQ", "IN_ORBIT"),
        shipAt("SHIP-4", "X1-B-HQ"),
        shipAt("SHIP-5", "X1-B-HQ"),
      ];
      await pool.query("INSERT INTO ship_task (ship_symbol, phase, pinned_kind, updated_at) VALUES ('SHIP-1', 'TRAVEL_TO_ASTEROID', 'mining', now())");
      await arm("shadow");
      expect(await chosen()).toBe("SHIP-4");
      game.ships = game.ships.filter((s) => s.symbol !== "SHIP-4" && s.symbol !== "SHIP-5");
      expect(await chosen()).toBe("SHIP-3");
    });

    it("uses a waypoint that refused last", async () => {
      game.ships = [shipAt("SHIP-1", "X1-A-HQ"), shipAt("SHIP-2", "X1-A-GATE")];
      game.negotiate = 400;
      await arm();
      await tick();
      expect(askedBy()).toEqual(["SHIP-1"]);
      await tick(5 * MINUTE);
      expect(askedBy()).toEqual(["SHIP-1", "SHIP-2"]);
    });

    it("reads the waypoints without a token", async () => {
      await arm("shadow");
      stub.calls.splice(0);
      await read();
      const waypointReads = stub.calls.filter((c) => c.url.endsWith("/waypoints"));
      expect(waypointReads).not.toHaveLength(0);
      expect(waypointReads.map((c) => c.headers.authorization)).toEqual(waypointReads.map(() => undefined));
    });

    it("answers the list, state unknown, when navigation-service does not answer in 2 s", async () => {
      await arm("shadow");
      hold("/systems/X1-A/waypoints");
      expect(await read()).toMatchObject({ state: "unknown", reason: "stores-unreadable", pressable: false });
    }, 15_000);

    it("reads an uncharted system (401) as holding no faction waypoint", async () => {
      game.waypointsStatus = 401;
      await arm("shadow");
      expect(await read()).toMatchObject({ state: "waiting-for-ship", reason: "no-faction-waypoint" });
    });
  });

  describe("Shadow and the press", () => {
    it("says that it would ask, with which ship, and logs it once per change", async () => {
      await arm("shadow");
      expect(await read()).toEqual({ state: "asking", reason: null, until: null, shipSymbol: "SHIP-1", waypoint: "X1-A-HQ", stamp: "0", pressable: true });
      await tick();
      await tick();
      expect(await events()).toEqual([{ type: "negotiation_shadow", detail: { shipSymbol: "SHIP-1", waypoint: "X1-A-HQ" } }]);
      game.ships = [shipAt("SHIP-1", "X1-A-GATE")];
      await tick();
      expect(await eventTypes()).toEqual(["negotiation_shadow", "negotiation_shadow"]);
      expect(negotiations()).toHaveLength(0);
    });

    it("sends one request with the named ship", async () => {
      await arm("shadow");
      const res = await press();
      expect([res.status, res.body]).toEqual([200, { contractId: `${OFFER}-1` }]);
      expect(askedBy()).toEqual(["SHIP-1"]);
      expect((await events())[0].detail).toEqual({ shipSymbol: "SHIP-1", waypoint: "X1-A-HQ", by: "operator", actor: "user_2TestOperator" });
    });

    it("sends one request for two presses at once, and none for a used stamp", async () => {
      await arm("shadow");
      const next = await read();
      const body = { shipSymbol: next.shipSymbol, stamp: next.stamp };
      const release = hold("/ships/SHIP-1/negotiate/contract");
      const first = post("/autopilot/contracts/negotiate", body).then((r) => r);
      const second = post("/autopilot/contracts/negotiate", body).then((r) => r);
      await sent();
      expect(await read()).toMatchObject({ state: "asking", pressable: false });
      release();
      const answers = (await Promise.all([first, second])).map((r) => [r.status, (r.body as { error?: { message: string } }).error?.message]);
      expect(answers.sort()).toEqual([[200, undefined], [409, "already-sent"]]);
      const third = await post("/autopilot/contracts/negotiate", body);
      expect([third.status, third.body]).toEqual([409, { error: { message: "already-sent" } }]);
      expect(negotiations()).toHaveLength(1);
    });

    it("answers each 409 and 502 without a request unless the game was asked", async () => {
      const refusal = async (body: Record<string, unknown> = { shipSymbol: "SHIP-1", stamp: "0" }) => {
        const res = await post("/autopilot/contracts/negotiate", body);
        return [res.status, (res.body as { error: { message: string } }).error.message];
      };
      expect(await refusal()).toEqual([409, "disarmed"]);
      await arm("live");
      expect(await refusal()).toEqual([409, "live"]);
      await arm("shadow");
      await post("/autopilot/pause").expect(200);
      expect(await refusal()).toEqual([409, "paused"]);
      await arm("shadow");
      expect(await refusal({ shipSymbol: "SHIP-9", stamp: "0" })).toEqual([409, "changed"]);
      expect(await refusal({ shipSymbol: "SHIP-1", stamp: "7" })).toEqual([409, "already-sent"]);
      await setWeight(0);
      expect(await refusal()).toEqual([409, "changed"]);
      await setWeight(1);
      game.contractsStatus = 503;
      expect((await refusal())[0]).toBe(503);
      game.contractsStatus = 500;
      expect((await refusal())[0]).toBe(502);
      game.contractsStatus = 200;
      expect(await refusal({ shipSymbol: "SHIP-1" })).toEqual([400, "shipSymbol and stamp are required"]);
      expect(negotiations()).toHaveLength(0);
      game.negotiate = 400;
      expect(await refusal()).toEqual([409, "refused"]);
      await pool.query("TRUNCATE contract_request");
      game.negotiate = 503;
      expect(await refusal()).toEqual([502, "outcome-unknown"]);
    });

    it("is for an operator only", async () => {
      await arm("shadow");
      await post("/autopilot/contracts/negotiate", { shipSymbol: "SHIP-1", stamp: "0" }, machineBearer()).expect(403);
      const machine = bearer({ kind: "machine", scopes: ["fleet:control"] });
      await post("/autopilot/contracts/negotiate", { shipSymbol: "SHIP-1", stamp: "0" }, machine).expect(403);
      expect(negotiations()).toHaveLength(0);
    });

    it("asks with a ship in a running confirmed cycle, which goes on with it", async () => {
      await arm("shadow");
      await pool.query(
        `INSERT INTO ship_task (ship_symbol, phase, task_kind, asteroid_waypoint, updated_at)
         VALUES ('SHIP-1', 'TRAVEL_TO_ASTEROID', 'mining', 'X1-A-ROCK', $1)`,
        [clock.now()]
      );
      // A tank of 0 flies straight: this world sells no fuel, so a tank would find no way out of the field.
      game.ships[0].fuel = { current: 0, capacity: 0 };
      // What the press for a cycle does: mark the row, then register it as running.
      const cycle = await withTransaction(pool, (client) => startConfirmedCycle(client, clock, "SHIP-1", { actor: "user_op", continued: false }));
      (app.locals.confirmedCycles as ConfirmedCycles).start("SHIP-1", cycle);

      expect((await press()).status).toBe(200);
      expect(askedBy()).toEqual(["SHIP-1"]);
      await tick();

      const orbits = stub.calls.filter((c) => c.url === "/ships/SHIP-1/orbit");
      expect(orbits.map((c) => c.headers["x-work-cycle"])).toEqual([cycle]);
      expect(negotiations()).toHaveLength(1);
    });
  });

  describe("a request in flight: one game call, whoever comes next (restart: a second process)", () => {
    const BODY = "/ships/SHIP-1/negotiate/contract";
    const apps: Express[] = [];
    afterEach(async () => {
      releases.splice(0).forEach((release) => { release(); });
      for (const other of apps.splice(0)) {
        await stopBackgroundSchedulers(other);
        await request(other).post(`${V1}/autopilot/abort`).set("Authorization", bearer());
      }
    });
    /** A second process on the same database, which holds nothing in memory; `post` and `tick` go to it. */
    const restart = async () => {
      apps.push(app);
      app = build();
      await autopilotRestored(app);
    };
    /** A press with what a read shows now, which is the running request's own stamp. */
    const pressMidFlight = async () => {
      const { stamp } = await read();
      return await post("/autopilot/contracts/negotiate", { shipSymbol: "SHIP-1", stamp });
    };
    const finish = async (release: () => void, first: Promise<unknown>) => {
      release();
      await first;
      expect(negotiations()).toHaveLength(1);
    };

    it.each([false, true])("press, then a second press (restart: %s)", async (restarted) => {
      await arm("shadow");
      const release = hold(BODY);
      const first = press().then((r) => r);
      await sent();
      if (restarted) await restart();
      const second = await pressMidFlight();
      expect([second.status, second.body]).toEqual([409, { error: { message: "already-sent" } }]);
      await finish(release, first);
      expect((await first).status).toBe(200);
    });

    it.each([false, true])("press, then a Live tick (restart: %s)", async (restarted) => {
      await arm("shadow");
      const release = hold(BODY);
      const first = press().then((r) => r);
      await sent();
      if (restarted) await restart();
      await arm("live");
      clock.advance(31_000);
      await forceFleetTick(app);
      await finish(release, first);
    });

    it.each([false, true])("Live tick, then a press in Shadow (restart: %s)", async (restarted) => {
      await arm();
      clock.advance(31_000);
      const release = hold(BODY);
      const first = forceFleetTick(app);
      await sent();
      if (restarted) await restart();
      await arm("shadow");
      const second = await pressMidFlight();
      expect([second.status, second.body]).toEqual([409, { error: { message: "already-sent" } }]);
      await finish(release, first);
    });

    it("a ship taken between, and a lost answer: the pause still holds", async () => {
      await arm("shadow");
      game.negotiate = 503;
      const release = hold(BODY);
      const first = press().then((r) => r);
      await sent();
      const second = await pressMidFlight();
      expect(second.status).toBe(409);
      await finish(release, first);
      expect(await read()).toMatchObject({ state: "waiting-after-request", reason: "outcome-unknown" });
    });
  });

  describe("the detour: nobody is at a faction waypoint", () => {
    /** At ROCK (x 9): GATE (x 5) is 4 away, HQ (x 0) 9. */
    const at = (symbol: string, waypoint = "X1-A-ROCK", over: Partial<ReturnType<typeof shipAt>> = {}) => ({ ...shipAt(symbol, waypoint), ...over });
    const noFuelNeeded = { fuel: { current: 0, capacity: 0 } };
    const miner = (symbol: string, waypoint = "X1-A-ROCK") => at(symbol, waypoint, { ...noFuelNeeded, mounts: [{ symbol: "MOUNT_MINING_LASER_I" }, { symbol: "MOUNT_SURVEYOR_I" }] } as never);
    /** A probe: no mount, no hold, so it can do nothing but scout. */
    const probe = (symbol: string, waypoint = "X1-A-ROCK") =>
      at(symbol, waypoint, { ...noFuelNeeded, cargo: { units: 0, capacity: 0, inventory: [] }, mounts: [] } as never);

    const tasks = () => new ShipTaskRepo(pool, clock);
    const busy = async (shipSymbol: string, kind: "scout" | "mining", waypoint: string) => {
      const row = await tasks().getOrCreate(shipSymbol);
      await tasks().save(kind === "scout" ? startScoutTask(row, waypoint) : startMiningTask(row, waypoint));
    };
    const done = async (shipSymbol: string) => {
      await pool.query("UPDATE ship_task SET asteroid_waypoint = NULL, phase = 'IDLE' WHERE ship_symbol = $1", [shipSymbol]);
    };
    const sends = async () => (await events()).filter((e) => e.type === "negotiation_ship_sent").map((e) => e.detail);
    const rowOf = async (shipSymbol: string) => await tasks().get(shipSymbol);
    const waiting = (reason: string, shipSymbol: string | null = null, waypoint: string | null = null) => ({ state: "waiting-for-ship", reason, shipSymbol, waypoint });

    beforeEach(() => {
      game.markets = true;
      game.ships = [at("SHIP-1", "X1-A-ROCK", noFuelNeeded)];
    });

    it("sends an idle ship to the nearest faction waypoint as an ordinary scout task, once", async () => {
      await arm();
      await tick();
      expect(await rowOf("SHIP-1")).toMatchObject({ taskKind: "scout", asteroidWaypoint: "X1-A-GATE" });
      expect(await read()).toMatchObject(waiting("on-the-way", "SHIP-1", "X1-A-GATE"));
      await tick();
      expect(await sends()).toEqual([{ shipSymbol: "SHIP-1", waypoint: "X1-A-GATE" }]);
      expect(negotiations()).toHaveLength(0);
    });

    it("asks when the ship has arrived", async () => {
      await arm();
      await tick();
      game.ships = [at("SHIP-1", "X1-A-GATE", noFuelNeeded)];
      await tick(1000);
      expect(askedBy()).toEqual(["SHIP-1"]);
      expect(await sends()).toHaveLength(1);
    });

    it("sends nothing to the ship in the tick that gives it the task", async () => {
      const actions = () => stub.calls.filter((c) => c.method === "POST" && c.url.startsWith("/ships/SHIP-1/"));
      await arm();
      await tick();
      expect(await sends()).toHaveLength(1);
      expect(actions()).toEqual([]);
      await tick(1000);
      expect(actions()).toHaveLength(1);
    });

    it("plans the ship as usual after it has asked and priced the market", async () => {
      await pool.query("UPDATE knob SET value = 500 WHERE name = 'scout.creditsPerRefresh'");
      game.priced = true;
      await arm();
      await tick();
      game.ships = [at("SHIP-1", "X1-A-GATE", noFuelNeeded)];
      await tick(1000);
      await tick(1000);
      await tick(1000);
      expect(askedBy()).toEqual(["SHIP-1"]);
      expect(await rowOf("SHIP-1")).toMatchObject({ taskKind: "scout", asteroidWaypoint: "X1-A-HQ" });
      expect(await sends()).toHaveLength(1);
    });

    it("never sends a ship to another system", async () => {
      game.bare = ["X1-B"];
      game.ships = [at("SHIP-1", "X1-A-ROCK", noFuelNeeded), at("SHIP-2", "X1-B-ROCK", noFuelNeeded)];
      await arm();
      await post("/autopilot/ships/SHIP-1/manual").expect(200);
      await tick();
      expect(await sends()).toEqual([]);
      expect(await read()).toMatchObject(waiting("no-free-ship"));
    });

    it("takes the next ship when the nearest one has no way", async () => {
      game.ships = [at("SHIP-1", "X1-A-ROCK", { fuel: { current: 1, capacity: 100 } }), at("SHIP-2", "X1-A-FAR", noFuelNeeded)];
      await arm();
      await tick();
      expect(await sends()).toEqual([{ shipSymbol: "SHIP-2", waypoint: "X1-A-GATE" }]);
    });

    it("takes the next ship when the nearest one would end below the reserve floor", async () => {
      game.ships = [at("SHIP-1", "X1-A-ROCK"), at("SHIP-2", "X1-A-FAR", noFuelNeeded)];
      await pool.query("UPDATE knob SET value = 999999 WHERE name = 'credit.reserveFloor'");
      await arm();
      await tick();
      expect(await sends()).toEqual([{ shipSymbol: "SHIP-2", waypoint: "X1-A-GATE" }]);
    });

    it("waits for the same busy scout after a judgement that failed", async () => {
      game.ships = [miner("SHIP-1"), miner("SHIP-2")];
      await busy("SHIP-2", "scout", "X1-A-ROCK");
      await arm();
      await tick();
      game.contractsStatus = 500;
      await tick(1000);
      game.contractsStatus = 200;
      await done("SHIP-2");
      await tick(1000);
      expect((await sends()).map((s) => s.shipSymbol)).toEqual(["SHIP-2"]);
    });

    const confirm = async (shipSymbol: string, waypoint: string) => {
      await busy(shipSymbol, "scout", waypoint);
      const cycle = await withTransaction(pool, (client) => startConfirmedCycle(client, clock, shipSymbol, { actor: "user_op", continued: false }));
      (app.locals.confirmedCycles as ConfirmedCycles).start(shipSymbol, cycle);
    };

    it("in Shadow a scout left by Live does not hide the confirmed one on its way", async () => {
      game.ships = [at("SHIP-1", "X1-A-ROCK", noFuelNeeded), at("SHIP-2", "X1-A-ROCK", noFuelNeeded)];
      await arm("shadow");
      await busy("SHIP-1", "scout", "X1-A-HQ");
      await confirm("SHIP-2", "X1-A-GATE");
      expect(await read()).toMatchObject(waiting("on-the-way", "SHIP-2", "X1-A-GATE"));
    });

    it("in Shadow does not say a confirmed busy scout goes after its stop", async () => {
      await arm("shadow");
      await confirm("SHIP-1", "X1-A-ROCK");
      expect(await read()).toMatchObject(waiting("needs-detour", "SHIP-1", "X1-A-GATE"));
    });

    it("never starts while a ship is at a faction waypoint already", async () => {
      game.ships = [at("SHIP-1", "X1-A-HQ"), at("SHIP-2", "X1-A-ROCK", noFuelNeeded)];
      await arm();
      await tick();
      expect(askedBy()).toEqual(["SHIP-1"]);
      expect(await sends()).toEqual([]);
    });

    it("takes the scout before a nearer idle ship", async () => {
      game.ships = [miner("SHIP-1"), probe("SHIP-2", "X1-A-FAR")];
      await arm();
      await tick();
      expect((await sends()).map((s) => s.shipSymbol)).toEqual(["SHIP-2"]);
    });

    it("lets a busy scout end its stop, then sends it, though it could mine", async () => {
      game.ships = [miner("SHIP-1"), miner("SHIP-2")];
      await busy("SHIP-2", "scout", "X1-A-ROCK");
      await arm();
      await tick();
      expect(await sends()).toEqual([]);
      expect(await read()).toMatchObject(waiting("after-its-stop", "SHIP-2", "X1-A-GATE"));
      await done("SHIP-2");
      await tick(1000);
      expect((await sends()).map((s) => s.shipSymbol)).toEqual(["SHIP-2"]);
    });

    it("takes an idle ship when there is no scout, and catches one that was idle for one tick", async () => {
      game.ships = [miner("SHIP-1")];
      await busy("SHIP-1", "mining", "X1-A-ROCK");
      await arm();
      await tick();
      expect(await sends()).toEqual([]);
      expect(await read()).toMatchObject(waiting("no-free-ship"));
      await done("SHIP-1");
      await tick(1000);
      expect(await sends()).toHaveLength(1);
    });

    it.each(["mining", "contract"])("never takes a ship pinned to %s", async (kind) => {
      await arm();
      await tasks().getOrCreate("SHIP-1");
      await post("/autopilot/ships/SHIP-1/pin", { kind }).expect(200);
      await tick();
      expect(await sends()).toEqual([]);
      expect(await read()).toMatchObject(waiting("no-free-ship"));
    });

    it("never takes a manual ship, nor one whose system holds no faction market", async () => {
      await arm();
      await post("/autopilot/ships/SHIP-1/manual").expect(200);
      await tick();
      expect(await sends()).toEqual([]);
      expect(await read()).toMatchObject(waiting("no-free-ship"));
    });

    it("says so when no system holds a faction waypoint", async () => {
      game.ships = [at("SHIP-1", "X1-A-ROCK")];
      game.waypointsStatus = 401;
      await arm();
      await tick();
      expect(await read()).toMatchObject(waiting("no-faction-waypoint"));
    });

    it("takes no waypoint beyond the fuel, and says no-free-ship when none is left", async () => {
      game.ships = [at("SHIP-1", "X1-A-ROCK", { fuel: { current: 1, capacity: 100 } })];
      await arm();
      await tick();
      expect(await sends()).toEqual([]);
      expect(await read()).toMatchObject(waiting("no-free-ship"));
    });

    it("does not send a ship below the reserve floor", async () => {
      game.ships = [at("SHIP-1", "X1-A-ROCK", { fuel: { current: 100, capacity: 100 } })];
      await pool.query("UPDATE knob SET value = 1000000 WHERE name = 'credit.reserveFloor'");
      await arm();
      await tick();
      expect(await sends()).toEqual([]);
    });

    it("sends nobody to a waypoint that just refused", async () => {
      game.ships = [at("SHIP-1", "X1-A-GATE", noFuelNeeded)];
      game.negotiate = 400;
      await arm();
      await tick();
      expect(negotiations()).toHaveLength(1);
      game.ships = [at("SHIP-1", "X1-A-ROCK", noFuelNeeded)];
      await tick(6 * MINUTE);
      expect((await sends()).map((s) => s.waypoint)).toEqual(["X1-A-HQ"]);
    });

    it("sends nobody twice, also after a restart", async () => {
      game.ships = [at("SHIP-1", "X1-A-ROCK", noFuelNeeded), at("SHIP-2", "X1-A-ROCK", noFuelNeeded)];
      await arm();
      await tick();
      await stopBackgroundSchedulers(app);
      await post("/autopilot/abort").expect(200);
      app = build();
      await arm();
      await tick();
      expect(await sends()).toHaveLength(1);
      expect(await read()).toMatchObject({ reason: "on-the-way" });
    });

    it("moves nothing in Shadow and names the ship, also with a scout task left by Live", async () => {
      await arm("shadow");
      await tick();
      expect(await read()).toMatchObject({ ...waiting("needs-detour", "SHIP-1", "X1-A-GATE"), pressable: false });
      await tick();
      expect((await events()).map((e) => e.type)).toEqual(["negotiation_shadow"]);
      await busy("SHIP-1", "scout", "X1-A-HQ");
      expect(await read()).toMatchObject(waiting("needs-detour", "SHIP-1", "X1-A-HQ"));
      await tick();
      expect(await sends()).toEqual([]);
    });

    it("in Shadow awaits a scout in a running confirmed cycle", async () => {
      await arm("shadow");
      const row = await tasks().getOrCreate("SHIP-1");
      await tasks().save(startScoutTask(row, "X1-A-GATE"));
      const cycle = await withTransaction(pool, (client) => startConfirmedCycle(client, clock, "SHIP-1", { actor: "user_op", continued: false }));
      (app.locals.confirmedCycles as ConfirmedCycles).start("SHIP-1", cycle);
      expect(await read()).toMatchObject(waiting("on-the-way", "SHIP-1", "X1-A-GATE"));
    });

    it.each([
      ["a take", () => post("/autopilot/ships/SHIP-1/manual").expect(200)],
      ["a pin", () => post("/autopilot/ships/SHIP-1/pin", { kind: "mining" }).expect(200)],
      ["a pause", () => post("/autopilot/pause").expect(200)],
    ])("writes nothing when %s lands during the decision", async (_what, change) => {
      await arm();
      await tasks().getOrCreate("SHIP-1");
      const release = hold("/copy/agent");
      clock.advance(31_000);
      const ticking = forceFleetTick(app);
      await reached("/copy/agent");
      // Not awaited before the release: a pause and a take answer only after the unit in flight.
      const changing = change().then((r) => r);
      await new Promise((resolve) => setTimeout(resolve, 200));
      release();
      await Promise.all([changing, ticking]);
      expect(await sends()).toEqual([]);
      expect(await rowOf("SHIP-1")).toMatchObject({ asteroidWaypoint: null });
    });
  });

  describe("a turn that grew old before the call (L1 of the re-review)", () => {
    it("sends nothing when a database read after the turn hung for minutes", async () => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let taken = false;
      let hung = false;
      const slow = new Proxy(pool, {
        get(of, name) {
          if (name === "query") {
            return async (text: string, values?: unknown[]) => {
              if (text.includes("INSERT INTO contract_request")) taken = true;
              else if (taken && !hung && text.includes("FROM ship_task WHERE ship_symbol")) {
                hung = true;
                await held;
              }
              return await of.query(text, values);
            };
          }
          const value = Reflect.get(of, name) as unknown;
          return typeof value === "function" ? (value.bind(of) as unknown) : value;
        },
      });
      await stopBackgroundSchedulers(app);
      app = build(slow);
      releases.push(release);
      await arm("shadow");
      const pressed = press().then((r) => r);
      await until(() => hung);
      clock.advance(6 * MINUTE);
      release();
      const res = await pressed;
      expect([res.status, res.body]).toEqual([409, { error: { message: "changed" } }]);
      expect(negotiations()).toHaveLength(0);
    });
  });

  describe("a change while it is at work", () => {
    const stop = {
      pause: () => post("/autopilot/pause"),
      abort: () => post("/autopilot/abort"),
      take: () => post("/autopilot/ships/SHIP-1/manual"),
    };
    const applied = (name: keyof typeof stop) =>
      until(async () => {
        if (name === "take") return (await pool.query("SELECT 1 FROM ship_task WHERE manual")).rows.length === 1;
        const res = await request(app).get(`${V1}/autopilot/status`);
        return (res.body as { status: string }).status === (name === "pause" ? "paused" : "aborted");
      });

    it.each(["pause", "take"] as const)("a %s landing during the reads of a tick: nothing sent", async (name) => {
      await arm();
      clock.advance(31_000);
      const release = hold("/systems/X1-A/waypoints");
      const ticked = forceFleetTick(app);
      await reached("/systems/X1-A/waypoints");
      const answered = stop[name]().then((r) => r);
      await applied(name);
      release();
      expect((await answered).status).toBe(200);
      await ticked;
      expect(negotiations()).toHaveLength(0);
    });

    it.each(["pause", "abort", "take"] as const)("a %s during a press answers after the request", async (name) => {
      await arm("shadow");
      const release = hold("/ships/SHIP-1/negotiate/contract");
      const pressed = press().then((r) => r);
      await sent();
      let done = false;
      const answered = stop[name]().then((r) => { done = true; return r; });
      await applied(name);
      // Round trips after the change took hold: an answer that did not wait would be here by now.
      for (let i = 0; i < 5; i++) await request(app).get(`${V1}/autopilot/status`);
      expect(done).toBe(false);
      release();
      expect((await answered).status).toBe(200);
      expect((await pressed).status).toBe(200);
    });
  });
});
