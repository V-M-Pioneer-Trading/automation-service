import fs from "node:fs";
import path from "node:path";
import request from "supertest";
import type { Express } from "express";
import type { Pool } from "pg";
import { createPool, migrate } from "../db";
import { INACTIVE_TOKEN } from "../testSupport/authTokens";
import { createTestApp } from "../testSupport/createTestApp";
import { databaseUrl } from "../testSupport/databaseUrl";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Stub } from "../testSupport/stubServers";

/**
 * meta#199: a visitor can look, not touch. Every mutating operation in openapi.json, built at runtime so a new
 * route is covered the day it lands, answers 401 to a caller with no session: no credential, a malformed body, an
 * oversized body, a bad token. Nothing reaches a game client and nothing is written.
 */
const spec = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "openapi.json"), "utf8")) as {
  paths: Record<string, Record<string, unknown>>;
};
const WRITES = new Set(["post", "put", "patch", "delete"]);
const operations = Object.entries(spec.paths).flatMap(([route, methods]) =>
  Object.keys(methods).map((method) => ({
    method,
    // Path parameters get a well-formed value: the guard answers before it is looked at.
    path: route.replace(/\{[^}]*\}/g, "MINING-1"),
    write: WRITES.has(method),
  }))
);
const writes = operations.filter((o) => o.write);

describe("a visitor cannot write (meta#199)", () => {
  let pool: Pool;
  let upstream: Stub;
  let app: Express;

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDatabase(pool);
    upstream = await startStub(() => ({ status: 500, body: { error: { message: "no call expected" } } }));
    // A fleet scheduler, metrics and anomaly detection, so every route is registered: an omitted route answers 404.
    app = createTestApp(
      pool,
      undefined,
      {
        agentServiceUrl: upstream.url,
        fleetServiceUrl: upstream.url,
        navigationServiceUrl: upstream.url,
        miningShipSymbol: "MINING-1",
        schedulerIntervalMs: 100_000,
        replanIntervalMs: 300_000,
      },
      { rollupIntervalMs: 100_000 },
      { intervalMs: 100_000 }
    );
  });
  afterEach(async () => {
    await (app.locals.stopBackgroundSchedulers as () => Promise<void>)();
    await upstream.close();
  });

  const send = (method: string, url: string) => (request(app) as unknown as Record<string, (u: string) => request.Test>)[method](url);

  it("covers the write operations of the spec", () => {
    expect(writes.length).toBeGreaterThanOrEqual(11); // the 11 of today; a new one is covered the day it lands
  });

  // Public reads are not sent here: they reach stores by design. The spec's reads are matched to routePolicy in openapi.test.ts.
  it("registers every write route of the spec: none answers the not-found envelope with no session", async () => {
    for (const op of writes) {
      const res = await send(op.method, op.path);
      expect({ op: `${op.method} ${op.path}`, notFound: res.status === 404 && (res.body as { error?: { message?: string } }).error?.message === "not found" }).toEqual({
        op: `${op.method} ${op.path}`,
        notFound: false,
      });
    }
    expect(upstream.calls).toEqual([]);
  });

  const refusals: [string, (r: request.Test) => request.Test][] = [
    ["no credential and an empty body", (r) => r],
    ["no credential and malformed JSON", (r) => r.set("Content-Type", "application/json").send("{not json")],
    ["no credential and an oversized body", (r) => r.set("Content-Type", "application/json").send(JSON.stringify({ pad: "x".repeat(200_000) }))],
    ["a bad token", (r) => r.set("Authorization", `Bearer ${INACTIVE_TOKEN}`)],
    ["a bad token and malformed JSON", (r) => r.set("Authorization", `Bearer ${INACTIVE_TOKEN}`).set("Content-Type", "application/json").send("{not json")],
  ];

  it.each(refusals)("every write operation answers 401 for %s, with no client call and nothing stored", async (_name, shape) => {
    for (const op of writes) {
      const res = await shape(send(op.method, op.path));
      expect({ op: `${op.method} ${op.path}`, status: res.status }).toEqual({ op: `${op.method} ${op.path}`, status: 401 });
    }
    expect(upstream.calls).toEqual([]);
    expect((await pool.query("SELECT count(*)::int AS n FROM event_log")).rows[0]).toEqual({ n: 0 });
  });
});
