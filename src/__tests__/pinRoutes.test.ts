import request from "supertest";
import type { Express } from "express";
import type { Pool } from "pg";
import { createTestApp } from "../testSupport/createTestApp";
import { bearer, bearerWithoutScope, machineBearer, TEST_ACTOR } from "../testSupport/authTokens";
import { createPool, migrate } from "../db";
import { databaseUrl } from "../testSupport/databaseUrl";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Stub } from "../testSupport/stubServers";

// meta#192: pin a ship to a kind of work. A pin reads the stored ship once (meta#320, capability check: pinCapability.test.ts); unpin and bad input read nothing.
describe("pin and unpin routes", () => {
  let pool: Pool;
  let upstream: Stub;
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
    // One stub stands in for all three upstreams and records every call. It holds the two ships these tests pin, with no mounts listed (unknown, so capable); any other call is an error.
    upstream = await startStub((req) => {
      const ship = /^\/copy\/ships\/(MINING-1|OTHER-7)$/.exec(req.url)?.[1];
      if (ship !== undefined) {
        return {
          status: 200,
          body: {
            symbol: ship,
            nav: { systemSymbol: "X1", waypointSymbol: "X1-HOME", status: "DOCKED", route: { arrival: "2026-01-01T00:00:00Z" } },
            cooldown: { expiration: null },
            fuel: { current: 100, capacity: 100 },
            cargo: { units: 0, capacity: 40, inventory: [] },
          },
        };
      }
      return { status: 500, body: { error: { message: "no other upstream call expected" } } };
    });
    apps = [];
  });
  afterEach(async () => {
    for (const a of apps) {
      await request(a).post(`${base}/abort`).set("Authorization", bearer());
      await (a.locals.stopBackgroundSchedulers as () => Promise<void>)();
    }
    await upstream.close();
  });

  const base = "/api/automation/v1/autopilot";
  const app = (): Express => {
    const a = createTestApp(pool, undefined, {
      agentServiceUrl: upstream.url,
      fleetServiceUrl: upstream.url,
      navigationServiceUrl: upstream.url,
      marketServiceUrl: upstream.url,
      schedulerIntervalMs: 100_000,
      replanIntervalMs: 300_000,
    });
    apps.push(a);
    return a;
  };

  interface TaskBody {
    task: { shipSymbol: string; pinnedKind: string | null; manual: boolean; updatedAt: string; asteroidWaypoint: string | null };
  }
  interface EventsBody {
    events: { type: string; detail: Record<string, unknown> }[];
  }
  const pin = (a: Express, ship: string, body: unknown, auth = bearer()) =>
    request(a).post(`${base}/ships/${ship}/pin`).set("Authorization", auth).send(body as object);
  const unpin = (a: Express, ship: string, auth = bearer()) =>
    request(a).post(`${base}/ships/${ship}/unpin`).set("Authorization", auth).send({});
  const pinEvents = async (a: Express) =>
    ((await request(a).get(`${base}/events`)).body as EventsBody).events.filter((e) => e.type.startsWith("ship_pinned") || e.type === "ship_unpinned");
  const storedPin = async (ship: string) =>
    (await pool.query<{ pinned_kind: string | null }>(`SELECT pinned_kind FROM ship_task WHERE ship_symbol = $1`, [ship])).rows[0]?.pinned_kind;

  it.each(["mining", "contract", "scout"])("pins to %s: the answer and both task reads show it, one event", async (kind) => {
    const a = app();
    const res = await pin(a, "MINING-1", { kind });
    expect(res.status).toBe(200);
    expect((res.body as TaskBody).task).toMatchObject({ shipSymbol: "MINING-1", pinnedKind: kind });
    const one = await request(a).get(`${base}/ships/MINING-1`);
    expect((one.body as TaskBody).task.pinnedKind).toBe(kind);
    const all = await request(a).get(`${base}/ships`);
    expect((all.body as { tasks: TaskBody["task"][] }).tasks.map((t) => t.pinnedKind)).toEqual([kind]);
    expect(await pinEvents(a)).toEqual([
      expect.objectContaining({ type: "ship_pinned", detail: { shipSymbol: "MINING-1", kind, previousKind: null, actor: TEST_ACTOR } }),
    ]);
  });

  it.each([["trade"], ["garbage"], [""], [7], [null]])("refuses the kind %p with 400 and writes nothing", async (kind) => {
    const a = app();
    expect((await pin(a, "MINING-1", { kind })).status).toBe(400);
    expect((await pin(a, "MINING-1", {})).status).toBe(400);
    expect(await storedPin("MINING-1")).toBeUndefined(); // not even a row
    expect(await pinEvents(a)).toEqual([]);
  });

  it("refuses a bad kind on a pinned ship without touching the pin", async () => {
    const a = app();
    await pin(a, "MINING-1", { kind: "scout" });
    expect((await pin(a, "MINING-1", { kind: "trade" })).status).toBe(400);
    expect(await storedPin("MINING-1")).toBe("scout");
  });

  it("refuses a malformed ship symbol with 400", async () => {
    const a = app();
    expect((await pin(a, "bad_symbol", { kind: "mining" })).status).toBe(400);
    expect((await unpin(a, "bad_symbol")).status).toBe(400);
  });

  it("pins a ship that has no row, creating an idle one (any ship, not only the dispatched one)", async () => {
    const a = app();
    const res = await pin(a, "OTHER-7", { kind: "contract" });
    expect(res.status).toBe(200);
    expect((res.body as TaskBody).task).toMatchObject({ shipSymbol: "OTHER-7", pinnedKind: "contract", asteroidWaypoint: null });
  });

  it("replaces a pin and records the previous kind; the same kind again is a no-op with no event", async () => {
    const a = app();
    await pin(a, "MINING-1", { kind: "mining" });
    await pin(a, "MINING-1", { kind: "mining" });
    expect(await pinEvents(a)).toHaveLength(1);
    const res = await pin(a, "MINING-1", { kind: "scout" });
    expect((res.body as TaskBody).task.pinnedKind).toBe("scout");
    const events = await pinEvents(a);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ type: "ship_pinned", detail: { kind: "scout", previousKind: "mining" } });
  });

  it("unpin clears the pin and stamps updated_at, with one event; a second unpin is a 200 no-op", async () => {
    await pool.query(
      `INSERT INTO ship_task (ship_symbol, phase, pinned_kind, updated_at) VALUES ('MINING-1', 'TRAVEL_TO_ASTEROID', 'scout', '2026-01-01T00:00:00Z')`
    );
    const a = app();
    const res = await unpin(a, "MINING-1");
    expect(res.status).toBe(200);
    const { task } = res.body as TaskBody;
    expect(task.pinnedKind).toBeNull();
    expect(new Date(task.updatedAt).getTime()).toBeGreaterThan(new Date("2026-01-01T00:00:00Z").getTime());
    expect((await unpin(a, "MINING-1")).status).toBe(200);
    expect(await pinEvents(a)).toEqual([
      expect.objectContaining({ type: "ship_unpinned", detail: { shipSymbol: "MINING-1", previousKind: "scout", actor: TEST_ACTOR } }),
    ]);
  });

  it("unpin of a ship with no row is 404 and creates none", async () => {
    const a = app();
    const res = await unpin(a, "MINING-1");
    expect(res.status).toBe(404);
    expect((res.body as { error: { message: string } }).error.message).toBe("no task for this ship yet");
    expect(await storedPin("MINING-1")).toBeUndefined();
  });

  it("does not touch the task: a ship mid-task keeps it, pinned or released", async () => {
    await pool.query(
      `INSERT INTO ship_task (ship_symbol, phase, asteroid_waypoint, updated_at) VALUES ('MINING-1', 'SURVEY', 'X1-BELT', now())`
    );
    const a = app();
    const pinned = await pin(a, "MINING-1", { kind: "contract" });
    expect((pinned.body as TaskBody).task).toMatchObject({ asteroidWaypoint: "X1-BELT", pinnedKind: "contract" });
    const released = await unpin(a, "MINING-1");
    expect((released.body as TaskBody).task).toMatchObject({ asteroidWaypoint: "X1-BELT", pinnedKind: null });
  });

  it("a pin on a manual ship is stored and shown, and survives take and back", async () => {
    const a = app();
    await request(a).post(`${base}/ships/MINING-1/manual`).set("Authorization", bearer()).send({});
    const res = await pin(a, "MINING-1", { kind: "mining" });
    expect((res.body as TaskBody).task).toMatchObject({ manual: true, pinnedKind: "mining" });
    const back = await request(a).post(`${base}/ships/MINING-1/autopilot`).set("Authorization", bearer()).send({});
    expect((back.body as TaskBody).task).toMatchObject({ manual: false, pinnedKind: "mining" });
  });

  it("pause, abort and re-arm leave the pin alone", async () => {
    const a = app();
    await pin(a, "MINING-1", { kind: "scout" });
    for (const step of ["arm", "pause", "abort", "arm"]) {
      await request(a).post(`${base}/${step}`).set("Authorization", bearer()).send({ mode: "shadow" });
      expect(await storedPin("MINING-1")).toBe("scout");
    }
  });

  it("refuses a caller without fleet:control, the supervisor, and a machine holding fleet:control", async () => {
    const a = app();
    for (const auth of [bearerWithoutScope(), machineBearer()]) {
      expect((await pin(a, "MINING-1", { kind: "mining" }, auth)).status).toBe(403);
      expect((await unpin(a, "MINING-1", auth)).status).toBe(403);
    }
    const machineControl = bearer({ sub: "machine_automation", kind: "machine", scopes: ["fleet:control"] });
    expect((await pin(a, "MINING-1", { kind: "mining" }, machineControl)).status).toBe(403);
    expect((await unpin(a, "MINING-1", machineControl)).status).toBe(403);
    expect((await request(a).post(`${base}/ships/MINING-1/pin`).send({ kind: "mining" })).status).toBe(401);
    expect(await storedPin("MINING-1")).toBeUndefined();
  });

  it("makes one stored-copy read per pin that gets past validation, one per task list read, and no other call, whatever it does", async () => {
    const a = app();
    await pin(a, "MINING-1", { kind: "mining" });
    await pin(a, "MINING-1", { kind: "scout" });
    await pin(a, "OTHER-7", { kind: "contract" });
    await unpin(a, "MINING-1");
    await unpin(a, "MISSING-1");
    await request(a).get(`${base}/ships`);
    await pin(a, "MINING-1", { kind: "trade" });
    await pin(a, "bad_symbol", { kind: "mining" });
    expect(upstream.calls.map((c) => `${c.method} ${c.url}`)).toEqual(["GET /copy/ships/MINING-1", "GET /copy/ships/MINING-1", "GET /copy/ships/OTHER-7", "GET /copy/ships"]);
  });

  it("writes only fixed fields into the event detail, never the caller's text", async () => {
    const a = app();
    await pin(a, "MINING-1", { kind: "mining", note: "free text" });
    const [event] = await pinEvents(a);
    expect(Object.keys(event.detail).sort()).toEqual(["actor", "kind", "previousKind", "shipSymbol"]);
  });
});
