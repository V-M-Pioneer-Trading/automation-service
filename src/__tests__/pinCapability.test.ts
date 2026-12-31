import request from "supertest";
import type { Express } from "express";
import type { Pool } from "pg";
import { createTestApp } from "../testSupport/createTestApp";
import { bearer } from "../testSupport/authTokens";
import { createPool, migrate } from "../db";
import { databaseUrl } from "../testSupport/databaseUrl";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Recorded, type Stub } from "../testSupport/stubServers";

// meta#320: a pin is refused for a kind the stored ship cannot do. The rule reads the stored copy only.
describe("pin capability (meta#320)", () => {
  let pool: Pool;
  let upstream: Stub;
  let apps: Express[];
  let ship: Record<string, unknown> | null;
  let copyStatus: number;

  const stored = (extra: Record<string, unknown>) => ({
    symbol: "SHIP-1",
    nav: { systemSymbol: "X1", waypointSymbol: "X1-HOME", status: "DOCKED", route: { arrival: "2026-01-01T00:00:00Z" } },
    cooldown: { expiration: null },
    fuel: { current: 100, capacity: 100 },
    cargo: { units: 0, capacity: 40, inventory: [] },
    ...extra,
  });
  const probe = { mounts: [], cargo: { units: 0, capacity: 0, inventory: [] } };
  const miner = (...symbols: string[]) => ({ mounts: symbols.map((symbol) => ({ symbol })) });

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDatabase(pool);
    apps = [];
    ship = stored({});
    copyStatus = 200;
    upstream = await startStub((req: Recorded) => {
      if (req.url === "/copy/ships/SHIP-1") {
        if (copyStatus !== 200) return { status: copyStatus, body: { error: { message: "x" } } };
        return ship === null ? { status: 404, body: { error: { message: "no ship" } } } : { status: 200, body: ship };
      }
      return { status: 404, body: { error: { message: "not stored" } } };
    });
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
  const pin = (a: Express, kind: string) => request(a).post(`${base}/ships/SHIP-1/pin`).set("Authorization", bearer()).send({ kind });
  const storedPin = async () => (await pool.query<{ pinned_kind: string | null }>(`SELECT pinned_kind FROM ship_task WHERE ship_symbol = 'SHIP-1'`)).rows[0]?.pinned_kind;
  const message = (res: request.Response) => (res.body as { error: { message: string } }).error.message;

  it("a probe (no mounts, no cargo hold) cannot be pinned to mining or contract, and nothing is written", async () => {
    ship = stored(probe);
    const a = app();
    const mining = await pin(a, "mining");
    expect(mining.status).toBe(409);
    expect(message(mining)).toBe("cannot mine: no mining mount");
    const contract = await pin(a, "contract");
    expect(contract.status).toBe(409);
    expect(message(contract)).toBe("cannot do contracts: no cargo hold");
    expect(await storedPin()).toBeUndefined();
    expect(((await request(a).get(`${base}/events`)).body as { events: { type: string }[] }).events.filter((e) => e.type === "ship_pinned")).toEqual([]);
  });

  it("a probe can be pinned to scout", async () => {
    ship = stored(probe);
    expect((await pin(app(), "scout")).status).toBe(200);
    expect(await storedPin()).toBe("scout");
  });

  it.each(["I", "II", "III"])("a mining laser %s with a surveyor and a hold can be pinned to mining", async (tier) => {
    ship = stored(miner(`MOUNT_MINING_LASER_${tier}`, "MOUNT_SURVEYOR_I"));
    expect((await pin(app(), "mining")).status).toBe(200);
  });

  it("a laser without a surveyor is refused with the surveyor phrase", async () => {
    ship = stored(miner("MOUNT_MINING_LASER_I"));
    const res = await pin(app(), "mining");
    expect(res.status).toBe(409);
    expect(message(res)).toBe("cannot mine: no surveyor mount");
  });

  it("mounts absent or null are unknown, not evidence: the pin is stored", async () => {
    const a = app();
    expect((await pin(a, "mining")).status).toBe(200);
    ship = stored({ mounts: null });
    expect((await pin(a, "contract")).status).toBe(200);
  });

  it("a same-kind re-pin is checked too", async () => {
    const a = app();
    expect((await pin(a, "mining")).status).toBe(200);
    ship = stored(probe);
    expect((await pin(a, "mining")).status).toBe(409);
    expect(await storedPin()).toBe("mining");
  });

  it("the copy not filled answers 503, a ship not in the copy 404, a failing agent-service 502, and nothing is stored", async () => {
    const a = app();
    copyStatus = 503;
    expect((await pin(a, "mining")).status).toBe(503);
    copyStatus = 500;
    expect((await pin(a, "mining")).status).toBe(502);
    copyStatus = 200;
    ship = null;
    const missing = await pin(a, "mining");
    expect(missing.status).toBe(404);
    expect(message(missing)).toBe("ship is not in the stored copy");
    expect(await storedPin()).toBeUndefined();
  });
});
