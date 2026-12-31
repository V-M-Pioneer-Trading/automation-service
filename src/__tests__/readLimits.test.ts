import http from "http";
import type { AddressInfo } from "net";
import type { Express } from "express";
import type { Pool } from "pg";
import request from "supertest";
import { createPool, MAX_POOL_CONNECTIONS, migrate } from "../db";
import { MAX_WAITING_READS } from "../readQueue";
import { autopilotRestored } from "../server";
import { forceFleetTick, stopBackgroundSchedulers } from "../testSupport/appHooks";
import { bearer } from "../testSupport/authTokens";
import { createTestApp } from "../testSupport/createTestApp";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Recorded, type Stub } from "../testSupport/stubServers";
import { SHIP, T0, World } from "../testSupport/world";

// The limits of the public reads (meta#533).
const API = "/api/automation/v1";
/** What a request the edge proxy passed on carries. */
const PUBLIC = { "X-Forwarded-For": "203.0.113.9" };
/** One under way and those that wait behind it. */
const PLACES = MAX_WAITING_READS + 1;
const STORED = ["/autopilot/events", "/planner/knobs", "/planner/model", "/metrics/context", "/anomalies/digest"];
const SHIPS = "/autopilot/ships";
const ONE_SHIP = `/autopilot/ships/${SHIP}`;
const CONTRACTS = "/autopilot/contracts";
const EVALUATION = `/planner/evaluation?ships=${SHIP}`;
const VERDICT = `/autopilot/ships/${SHIP}/hand-control`;
/** Each queue: one of its reads and what its refusal calls it. */
const QUEUES: [string, string][] = [
  ["/autopilot/events", "stored"],
  [SHIPS, "ship list"],
  [ONE_SHIP, "ship"],
  [CONTRACTS, "contract"],
  [EVALUATION, "evaluation"],
  [VERDICT, "hand-control"],
];
/** How long a read holds its connection in the timing case. */
const HELD_SECONDS = 4;

describe("the limits of the public reads (meta#533)", () => {
  let real: Pool;
  let pool: Pool;
  let upstream: Stub;
  let world: World;
  let clock: FakeClock;
  let app: Express;
  let server: http.Server;
  let arrived: number;
  /** What a query of the database does first while `holding`. */
  let holding: "no" | "gate" | "sleep";
  let waiting: (() => void)[];
  let queries: string[];
  let failure: Error | null;
  /** The stored copy's side: answering, hanging or refusing. */
  let copy: "answering" | "hanging" | "refusing";

  const release = (): void => {
    holding = "no";
    for (const resolve of waiting) resolve();
    waiting = [];
  };

  beforeAll(async () => {
    real = createPool(databaseUrl());
    await migrate(real);
    pool = new Proxy(real, {
      get(of, name) {
        if (name === "query") {
          return async (text: string, values?: unknown[]) => {
            queries.push(text);
            if (holding === "gate") await new Promise<void>((resolve) => waiting.push(resolve));
            else if (holding === "sleep") await of.query("SELECT pg_sleep($1)", [HELD_SECONDS]);
            if (failure !== null) throw failure;
            return of.query(text, values);
          };
        }
        const value = Reflect.get(of, name) as unknown;
        return typeof value === "function" ? (value.bind(of) as unknown) : value;
      },
    });
  });
  afterAll(async () => {
    await real.end();
  });
  beforeEach(async () => {
    await resetDatabase(real);
    holding = "no";
    waiting = [];
    queries = [];
    failure = null;
    copy = "answering";
    clock = new FakeClock(T0);
    world = new World(clock);
    world.fieldType = "ASTEROID_FIELD";
    upstream = await startStub((req: Recorded) => {
      const stored = req.url.startsWith("/copy");
      if (stored && copy === "hanging") return { status: 200, body: {}, until: new Promise<void>(() => undefined) };
      if (stored && copy === "refusing") return { status: 503, body: { error: { message: "down" } } };
      return world.answer(req);
    });
    app = createTestApp(
      pool,
      clock,
      { agentServiceUrl: upstream.url, fleetServiceUrl: upstream.url, navigationServiceUrl: upstream.url, marketServiceUrl: upstream.url, schedulerIntervalMs: 10_000_000, replanIntervalMs: 10_000_000 },
      { intervalMs: 10_000_000, webhookUrl: undefined, webhookFormat: "json", telegramChatId: undefined } as never
    );
    await autopilotRestored(app);
    arrived = 0;
    server = app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    server.on("request", () => arrived++);
  });
  afterEach(async () => {
    release();
    await request(app).post(`${API}/autopilot/abort`).set("Authorization", bearer());
    await stopBackgroundSchedulers(app);
    server.closeAllConnections();
    server.close();
    await upstream.close();
  });

  const get = (path: string, headers: Record<string, string> = PUBLIC) => request(server).get(API + path).set(headers).then((r) => r);
  const until = async (condition: () => boolean): Promise<void> => {
    while (!condition()) await new Promise((resolve) => setTimeout(resolve, 5));
  };
  /** `n` reads of `path`, sent and arrived; the last gets a moment to take its place. */
  async function fill(path: string, n: number, headers?: Record<string, string>) {
    const expected = arrived + n;
    const reads = Array.from({ length: n }, () => get(path, headers));
    await until(() => arrived >= expected);
    await new Promise((resolve) => setTimeout(resolve, 20));
    return reads;
  }
  const fillAll = async (paths: readonly string[] = QUEUES.map(([path]) => path)) => {
    const reads: ReturnType<typeof get>[] = [];
    for (const path of paths) reads.push(...(await fill(path, PLACES)));
    return reads;
  };
  const statuses = async (reads: ReturnType<typeof get>[]): Promise<number[]> => [...new Set((await Promise.all(reads)).map((r) => r.status))];
  const refusal = async (path: string, headers?: Record<string, string>) => {
    const r = await get(path, headers);
    return [r.status, r.headers["retry-after"], r.body as unknown];
  };
  const busy = (what: string) => [503, "1", { error: { message: `too many ${what} reads are waiting: try again` } }];
  const calls = (url: string) => upstream.calls.filter((c) => c.url === url).length;
  const post = (path: string, body: object = {}) => request(server).post(`${API}/${path}`).set("Authorization", bearer()).send(body);
  const withRow = () => real.query("INSERT INTO ship_task (ship_symbol, phase, updated_at) VALUES ($1, 'IDLE', now())", [SHIP]);

  it.each(QUEUES)("%s: one too many is a 503 with Retry-After at once", async (path, what) => {
    await withRow();
    holding = "gate";
    const reads = await fill(path, PLACES);
    expect(await refusal(path)).toEqual(busy(what));
    release();
    expect(await statuses(reads)).toEqual([200]);
  });

  it.each(STORED)("%s waits in the one queue of the reads of our database", async (path) => {
    holding = "gate";
    const reads = await fill("/autopilot/events", PLACES);
    expect(await refusal(path)).toEqual(busy("stored"));
    release();
    await Promise.all(reads);
  });

  it("refuses no other queue's read when one is full", async () => {
    await withRow();
    holding = "gate";
    const reads = await fill("/autopilot/events", PLACES);
    holding = "no";
    expect(await statuses([SHIPS, ONE_SHIP, CONTRACTS, EVALUATION, VERDICT, "/autopilot/status"].map((p) => get(p)))).not.toContain(503);
    release();
    await Promise.all(reads);
  });

  it("reads what the autopilot does about the next contract inside the contract queue (meta#511)", async () => {
    holding = "gate";
    const reads = await fill(CONTRACTS, 10);
    release();
    expect(await statuses(reads)).toEqual([200]);
    // The one under way, and the one the nine others joined.
    expect(queries.filter((q) => q.includes("FROM contract_request"))).toHaveLength(2);
  });

  it("keeps an invalid request's 400 when the queue is full", async () => {
    holding = "gate";
    const reads = await fillAll(["/autopilot/events", EVALUATION]);
    expect((await get("/planner/knobs?class=nope")).status).toBe(400);
    expect((await get("/planner/evaluation?ships=")).status).toBe(400);
    release();
    await Promise.all(reads);
  });

  it("frees the places after failures", async () => {
    holding = "gate";
    const reads = await fill("/autopilot/events", PLACES);
    failure = new Error("down");
    const silenced = jest.spyOn(console, "error").mockImplementation(() => undefined);
    release();
    expect(await statuses(reads)).toEqual([500]);
    silenced.mockRestore();
    failure = null;
    expect(await statuses(await fill("/autopilot/events", PLACES))).toEqual([200]);
  });

  /** `n` callers of `path` who hang up once their request is in. */
  async function leave(path: string, n: number) {
    const gone: Promise<unknown>[] = [];
    const seen = (_req: http.IncomingMessage, res: http.ServerResponse) => gone.push(new Promise((resolve) => res.once("close", resolve)));
    server.on("request", seen);
    const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}${API}${path}`;
    const expected = arrived + n;
    const clients = Array.from({ length: n }, () => http.get(url, { agent: false, headers: PUBLIC }).on("error", () => undefined));
    await until(() => arrived >= expected);
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (const client of clients) client.destroy();
    await Promise.all(gone);
    server.off("request", seen);
  }

  it.each(["/autopilot/events", SHIPS])("%s: asks nothing for callers who have left, frees their places and logs nothing", async (path) => {
    await withRow();
    const logged = jest.spyOn(console, "error");
    holding = "gate";
    const first = await fill(path, 1);
    await leave(path, MAX_WAITING_READS);
    queries = [];
    release();
    expect(await statuses(first)).toEqual([200]);
    expect(await statuses(await fill(path, 1))).toEqual([200]);
    expect(queries.length).toBeLessThanOrEqual(1);
    holding = "gate";
    const again = await fill(path, PLACES);
    release();
    expect(await statuses(again)).toEqual([200]);
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  it.each([
    [SHIPS, "/copy/ships"],
    [CONTRACTS, "/copy/contracts"],
  ])("%s: joins the read that waits, never the one under way", async (path, read) => {
    await withRow();
    holding = "gate";
    const first = await fill(path, 1);
    const second = await fill(path, 1);
    const more = await fill(path, 10);
    release();
    expect(await statuses([...first, ...second, ...more])).toEqual([200]);
    expect(calls(read)).toBe(2);
    expect((await more[9]).body).toEqual((await second[0]).body);
  });

  it("meets no 503: ten tabs at one moment", async () => {
    await withRow();
    holding = "gate";
    const reads: ReturnType<typeof get>[] = [];
    for (let tab = 0; tab < 10; tab++) {
      for (const path of ["/autopilot/events", "/planner/knobs", "/planner/model", "/anomalies/digest", SHIPS, CONTRACTS]) reads.push(...(await fill(path, 1)));
    }
    release();
    expect(await statuses(reads)).toEqual([200]);
  });

  it("answers ten tabs within about two copy timeouts when the stored copy hangs", async () => {
    await withRow();
    copy = "hanging";
    const began = performance.now();
    const lists: ReturnType<typeof get>[] = [];
    for (let tab = 0; tab < 10; tab++) lists.push(...(await fill(SHIPS, 1)));
    expect((await get("/autopilot/events")).status).toBe(200);
    expect(performance.now() - began).toBeLessThan(3_000);
    const answers = await Promise.all(lists);
    expect([...new Set(answers.map((a) => a.status))]).toEqual([200]);
    expect([...new Set(answers.map((a) => JSON.stringify((a.body as { tasks: { unable: string[] }[] }).tasks[0].unable)))]).toEqual(["[]"]);
    expect(performance.now() - began).toBeLessThan(8_000);
    copy = "answering";
  }, 30_000);

  it("answers the services' verdict while its queue is full, and lets every other read wait whoever asks", async () => {
    await withRow();
    holding = "gate";
    const reads = await fillAll();
    holding = "no";
    expect((await get(VERDICT, {})).status).toBe(200);
    expect(await refusal(VERDICT, { "X-Forwarded-For": "" })).toEqual(busy("hand-control"));
    for (const [path, what] of QUEUES.filter(([p]) => p !== VERDICT)) expect(await refusal(path, {})).toEqual(busy(what));
    release();
    await Promise.all(reads);
  });

  it("takes a press while the evaluation queue is full", async () => {
    await post("autopilot/arm", { mode: "shadow" });
    const listed = await get(EVALUATION);
    const { stamp, proposal } = (listed.body as { evaluations: { stamp: string; proposal: { kind: string; target: string } }[] }).evaluations[0];
    holding = "gate";
    const reads = await fill(EVALUATION, PLACES);
    holding = "no";
    const press = await post(`autopilot/ships/${SHIP}/cycle`, { ...proposal, proposal: true, stamp });
    expect(press.status).toBe(200);
    release();
    await Promise.all(reads);
  });

  const actions = () => upstream.calls.filter((c) => c.method === "POST").length;
  /** One verdict for a service and one tick that sends an action, in ms. */
  const measure = async () => {
    clock.advance(60_000);
    let began = performance.now();
    expect((await get(VERDICT, {})).status).toBe(200);
    const verdict = performance.now() - began;
    const before = actions();
    began = performance.now();
    await forceFleetTick(app);
    const tick = performance.now() - began;
    return { verdict, tick, acted: actions() > before };
  };

  it.each(["answering", "refusing"] as const)("a verdict and a tick take about as long with every queue full (stored copy %s)", async (state) => {
    await withRow();
    await post("autopilot/arm", { mode: "live" });
    // Until the ship is at work: from then on every tick sends its next step.
    for (let ticks = 0; ticks < 5 && actions() === 0; ticks++) {
      clock.advance(60_000);
      await forceFleetTick(app);
    }
    copy = state;
    const silenced = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const without = await measure();

    holding = "sleep";
    // A list of contracts reads the stored copy first: with a refusing copy it answers at once and holds no place.
    const paths = QUEUES.map(([path]) => path).filter((p) => state === "answering" || p !== CONTRACTS);
    const before = queries.length;
    const reads = await fillAll(paths);
    await until(() => queries.length >= before + paths.length);
    holding = "no";
    const loaded = await measure();
    process.stdout.write(`meta#533 ${state} ms without ${JSON.stringify(without)} with ${JSON.stringify(loaded)}\n`);

    expect(loaded.acted).toBe(without.acted);
    expect(without.acted).toBe(state === "answering");
    // Waiting behind a public read would cost most of HELD_SECONDS.
    expect(loaded.verdict).toBeLessThan(without.verdict + 1500);
    expect(loaded.tick).toBeLessThan(without.tick + 1500);
    server.closeAllConnections();
    await Promise.allSettled(reads);
    // The reads under way end their sleep before the next case takes the database over.
    await new Promise((resolve) => setTimeout(resolve, HELD_SECONDS * 1000));
    silenced.mockRestore();
  }, 60_000);

  it("has a pool that all public queues together do not fill", () => {
    expect(MAX_POOL_CONNECTIONS).toBe(20);
    expect((real as unknown as { options: { max: number } }).options.max).toBe(MAX_POOL_CONNECTIONS);
  });
});
