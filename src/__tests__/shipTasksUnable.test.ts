import http from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";
import type { Pool } from "pg";
import { createTestApp } from "../testSupport/createTestApp";
import { createPool, migrate } from "../db";
import { databaseUrl } from "../testSupport/databaseUrl";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Stub } from "../testSupport/stubServers";

// meta#355: both task reads carry `unable`, from the stored copy, with no game call and never a failed read.
describe("task reads carry unable", () => {
  let pool: Pool;
  let upstream: Stub;
  let copy: { status: number; body: unknown };
  const closers: (() => Promise<void>)[] = [];

  const ship = (symbol: string, extra: Record<string, unknown> = {}) => ({
    symbol,
    nav: { systemSymbol: "X1", waypointSymbol: "X1-A", status: "DOCKED", route: { arrival: "2026-01-01T00:00:00Z" } },
    cooldown: { expiration: null },
    fuel: { current: 1, capacity: 1 },
    cargo: { units: 0, capacity: 10, inventory: [] },
    ...extra,
  });
  const MINING = { mounts: [{ symbol: "MOUNT_MINING_LASER_I" }, { symbol: "MOUNT_SURVEYOR_I" }] };
  const PROBE = { mounts: [], cargo: { units: 0, capacity: 0, inventory: [] } };
  const NO_MINING = { reason: "cannot mine: no mining mount" };
  const NO_HOLD = { reason: "cannot do contracts: no cargo hold" };

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDatabase(pool);
    copy = { status: 200, body: [ship("A-1", PROBE), ship("B-1", MINING)] };
    upstream = await startStub((req) => {
      if (req.url === "/copy/ships") return copy;
      const one = /^\/copy\/ships\/([A-Z]-1)$/.exec(req.url)?.[1];
      if (one !== undefined) {
        const found = Array.isArray(copy.body) ? (copy.body as { symbol: string }[]).find((s) => s.symbol === one) : undefined;
        return copy.status === 200 && found !== undefined ? { status: 200, body: found } : { status: copy.status === 200 ? 404 : copy.status, body: "no" };
      }
      return { status: 500, body: "no other upstream call expected" };
    });
  });
  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
    await upstream.close();
  });

  const base = "/api/automation/v1/autopilot";
  const app = (url = upstream.url) => {
    const a = createTestApp(pool, undefined, {
      agentServiceUrl: url,
      fleetServiceUrl: upstream.url,
      navigationServiceUrl: upstream.url,
      marketServiceUrl: upstream.url,
      schedulerIntervalMs: 100_000,
      replanIntervalMs: 300_000,
    });
    closers.push(() => (a.locals.stopBackgroundSchedulers as () => Promise<void>)());
    return a;
  };
  const insert = (shipSymbol: string) =>
    pool.query(`INSERT INTO ship_task (ship_symbol, phase, updated_at) VALUES ($1, 'SURVEY', now())`, [shipSymbol]);
  interface Task {
    shipSymbol: string;
    unable?: { kind: string; reason: string }[];
  }
  const list = async (a: ReturnType<typeof app>) => {
    const res = await request(a).get(`${base}/ships`);
    expect(res.status).toBe(200);
    return Object.fromEntries((res.body as { tasks: Task[] }).tasks.map((t) => [t.shipSymbol, t.unable]));
  };
  const calls = () => upstream.calls.map((c) => `${c.method} ${c.url}`);

  it("list: one copy read for three rows, each ship its own unable, a ship missing from the copy empty", async () => {
    await insert("A-1");
    await insert("B-1");
    await insert("C-1");
    expect(await list(app())).toEqual({
      "A-1": [expect.objectContaining(NO_MINING), expect.objectContaining(NO_HOLD)],
      "B-1": [],
      "C-1": [],
    });
    expect(calls()).toEqual(["GET /copy/ships"]);
  });

  it("list: unable names the kind and does not depend on the pin", async () => {
    await insert("A-1");
    await pool.query(`UPDATE ship_task SET pinned_kind = 'scout' WHERE ship_symbol = 'A-1'`);
    expect(await list(app())).toEqual({ "A-1": [{ kind: "mining", ...NO_MINING }, { kind: "contract", ...NO_HOLD }] });
  });

  it("list: an empty fleet makes no copy read", async () => {
    expect(await list(app())).toEqual({});
    expect(calls()).toEqual([]);
  });

  it("single: one read of that ship, after the row; a 404 makes no call", async () => {
    await insert("A-1");
    const a = app();
    const res = await request(a).get(`${base}/ships/A-1`);
    expect(res.status).toBe(200);
    expect((res.body as { task: Task }).task.unable).toEqual([{ kind: "mining", ...NO_MINING }, { kind: "contract", ...NO_HOLD }]);
    expect((await request(a).get(`${base}/ships/Z-1`)).status).toBe(404);
    expect(calls()).toEqual(["GET /copy/ships/A-1"]);
  });

  it("single and list agree for a capable ship", async () => {
    await insert("B-1");
    const a = app();
    expect(((await request(a).get(`${base}/ships/B-1`)).body as { task: Task }).task.unable).toEqual([]);
    expect(await list(a)).toEqual({ "B-1": [] });
  });

  describe("fails open: still 200, unable empty", () => {
    const both = async (a: ReturnType<typeof app>) => {
      expect(await list(a)).toEqual({ "A-1": [] });
      const one = await request(a).get(`${base}/ships/A-1`);
      expect(one.status).toBe(200);
      expect((one.body as { task: Task }).task.unable).toEqual([]);
    };
    beforeEach(() => insert("A-1"));

    it.each([
      ["the copy is not filled yet (503)", 503],
      ["the copy answers 404", 404],
      ["the copy answers 500", 500],
    ])("%s", async (_name, status) => {
      copy = { status, body: "no copy yet" };
      await both(app());
    });
    it("agent-service refuses connections", async () => {
      await both(app("http://127.0.0.1:1"));
    });
    it("the copy holds a null entry and a ship without cargo", async () => {
      copy = { status: 200, body: [null, { symbol: "A-1", nav: {} }] };
      expect(await list(app())).toEqual({ "A-1": [] });
    });
    it("the copy is not a list", async () => {
      copy = { status: 200, body: { oops: true } };
      expect(await list(app())).toEqual({ "A-1": [] });
    });
    it("agent-service never answers: the read answers within the 2 s cap, not the default 15 s", async () => {
      const hung = http.createServer(() => undefined);
      await new Promise<void>((resolve) => hung.listen(0, "127.0.0.1", resolve));
      closers.push(
        () =>
          new Promise<void>((resolve) => {
            hung.closeAllConnections();
            hung.close(() => { resolve(); });
          })
      );
      const a = app(`http://127.0.0.1:${String((hung.address() as AddressInfo).port)}`);
      const started = Date.now();
      expect(await list(a)).toEqual({ "A-1": [] });
      expect(Date.now() - started).toBeLessThan(4_000);
    }, 10_000);
  });
});
