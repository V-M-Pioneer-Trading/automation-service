import request from "supertest";
import type { Pool } from "pg";
import { createTestApp } from "../testSupport/createTestApp";
import { bearer, machineBearer } from "../testSupport/authTokens";
import { createPool, migrate } from "../db";
import { databaseUrl } from "../testSupport/databaseUrl";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub } from "../testSupport/stubServers";

// Every 4xx answer a controller gives itself (meta#168), pinned by status and exact body.
// The envelope is what a caller parses; the wording is what an operator reads.
describe("controller error answers", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await resetDatabase(pool);
  });

  // The ship route is registered only with a fleet scheduler; nothing here arms it, so no upstream is called.
  const app = () =>
    createTestApp(pool, undefined, {
      agentServiceUrl: "http://127.0.0.1:1",
      fleetServiceUrl: "http://127.0.0.1:1",
      navigationServiceUrl: "http://127.0.0.1:1",
      marketServiceUrl: "http://127.0.0.1:1",
      schedulerIntervalMs: 100_000,
      replanIntervalMs: 300_000,
    });

  const base = "/api/automation/v1";

  it("POST /autopilot/arm answers 400 for an unknown mode", async () => {
    const res = await request(app()).post(`${base}/autopilot/arm`).set("Authorization", bearer()).send({ mode: "turbo" });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: { message: 'mode must be "live" or "shadow"' } });
  });

  it("POST /autopilot/pause answers 409 when not armed", async () => {
    const res = await request(app()).post(`${base}/autopilot/pause`).set("Authorization", bearer());
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: { message: "Cannot pause while disarmed" } });
  });

  it("POST /autopilot/abort answers 409 when neither armed nor paused", async () => {
    const res = await request(app()).post(`${base}/autopilot/abort`).set("Authorization", bearer());
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: { message: "Cannot abort while disarmed" } });
  });

  it("GET /autopilot/ships/:ship answers 404 for a ship with no task", async () => {
    const res = await request(app()).get(`${base}/autopilot/ships/NOPE-1`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { message: "no task for this ship yet" } });
  });

  // meta#320: the pin answers from one stored-copy read; the stub holds a probe and nothing else.
  const pinWith = async (shipSymbol: string) => {
    const copy = await startStub((req) =>
      req.url === "/copy/ships/PROBE-1"
        ? { status: 200, body: { symbol: "PROBE-1", nav: { systemSymbol: "X1", waypointSymbol: "X1-HOME", status: "DOCKED", route: { arrival: "2026-01-01T00:00:00Z" } }, cooldown: { expiration: null }, fuel: { current: 0, capacity: 0 }, cargo: { units: 0, capacity: 0, inventory: [] }, mounts: [] } }
        : { status: 404, body: { error: { message: "no ship" } } }
    );
    try {
      const a = createTestApp(pool, undefined, { agentServiceUrl: copy.url, fleetServiceUrl: copy.url, navigationServiceUrl: copy.url, marketServiceUrl: copy.url, schedulerIntervalMs: 100_000, replanIntervalMs: 300_000 });
      return await request(a).post(`${base}/autopilot/ships/${shipSymbol}/pin`).set("Authorization", bearer()).send({ kind: "mining" });
    } finally {
      await copy.close();
    }
  };

  it("POST /autopilot/ships/:ship/pin answers 409 with the reason alone for a kind the ship cannot do", async () => {
    const res = await pinWith("PROBE-1");
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: { message: "cannot mine: no mining mount" } });
  });

  it("POST /autopilot/ships/:ship/pin answers 404 for a ship the stored copy does not hold", async () => {
    const res = await pinWith("GONE-1");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { message: "ship is not in the stored copy" } });
  });

  it("GET /planner/knobs answers 400 for an unknown class", async () => {
    const res = await request(app()).get(`${base}/planner/knobs?class=bogus`);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: { message: 'class must be "model", "policy" or "alert"' } });
  });

  it("PUT /planner/knobs/:name answers 400 for a value that is not a finite number", async () => {
    const res = await request(app()).put(`${base}/planner/knobs/mine.taskWeight`).set("Authorization", bearer()).send({ value: "high" });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: { message: "value must be a finite number" } });
  });

  it("PUT /planner/knobs/:name answers 400 for a value outside the knob's range", async () => {
    const res = await request(app()).put(`${base}/planner/knobs/mine.taskWeight`).set("Authorization", bearer()).send({ value: 11 });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: { message: "mine.taskWeight must be between 0 and 10, got 11" } });
  });

  it("PUT /planner/knobs/:name answers 403 when the caller's kind may not write the knob's class", async () => {
    const res = await request(app()).put(`${base}/planner/knobs/mine.creditsPerCyclePrior`).set("Authorization", machineBearer()).send({ value: 1 });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: { message: "mine.creditsPerCyclePrior is a model knob; this caller may only write policy" } });
  });

  it("PUT /planner/knobs/:name answers 404 for an unknown knob", async () => {
    const res = await request(app()).put(`${base}/planner/knobs/no.such.knob`).set("Authorization", bearer()).send({ value: 1 });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { message: 'unknown knob "no.such.knob"' } });
  });

  it("POST /events answers 400 for a type outside the ai_ namespace", async () => {
    const res = await request(app()).post(`${base}/events`).set("Authorization", bearer()).send({ type: "armed" });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: { message: 'type must be a string starting with "ai_"' } });
  });

  it("POST /events answers 400 for a detail that is not an object", async () => {
    const res = await request(app()).post(`${base}/events`).set("Authorization", bearer()).send({ type: "ai_note", detail: [1] });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: { message: "detail must be an object" } });
  });
});
