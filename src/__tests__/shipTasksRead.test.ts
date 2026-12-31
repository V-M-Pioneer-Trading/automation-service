import request from "supertest";
import type { Pool } from "pg";
import { createTestApp } from "../testSupport/createTestApp";
import { createPool, migrate } from "../db";
import { databaseUrl } from "../testSupport/databaseUrl";
import { resetDatabase } from "../testSupport/resetDatabase";

// GET /autopilot/ships (meta#217): every ship's task in one request, so the dashboard polls once, not once per ship.
describe("GET /autopilot/ships", () => {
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

  // Like the single read, served only with a fleet scheduler; nothing is armed, so no upstream is called.
  const app = () =>
    createTestApp(pool, undefined, {
      agentServiceUrl: "http://127.0.0.1:1",
      fleetServiceUrl: "http://127.0.0.1:1",
      navigationServiceUrl: "http://127.0.0.1:1",
      marketServiceUrl: "http://127.0.0.1:1",
      schedulerIntervalMs: 100_000,
      replanIntervalMs: 300_000,
    });

  const base = "/api/automation/v1/autopilot";

  /** A row as the scheduler leaves it, each ship in a distinct phase so rows cannot be mixed up. */
  const insert = (shipSymbol: string, phase: string, updatedAt: string) =>
    pool.query(`INSERT INTO ship_task (ship_symbol, phase, updated_at) VALUES ($1, $2, $3)`, [shipSymbol, phase, updatedAt]);

  it("answers an empty list, not 404, when no ship has a task", async () => {
    const res = await request(app()).get(`${base}/ships`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ tasks: [] });
  });

  it("answers the one task there is", async () => {
    await insert("A-1", "SURVEY", "2026-01-01T00:00:00Z");
    const res = await request(app()).get(`${base}/ships`);
    expect(res.status).toBe(200);
    const { tasks } = res.body as { tasks: { shipSymbol: string; phase: string }[] };
    expect(tasks.map((t) => [t.shipSymbol, t.phase])).toEqual([["A-1", "SURVEY"]]);
  });

  it("answers every task ordered by ship symbol, whatever the order they were written in", async () => {
    // The table is truncated, so a plain scan returns these in insert order: C-1, A-1, B-1. Only ORDER BY sorts them.
    await insert("C-1", "EXTRACT", "2026-01-01T00:00:00Z");
    await insert("A-1", "SURVEY", "2026-01-01T00:00:00Z");
    await insert("B-1", "SELL", "2026-01-01T00:00:00Z");
    const res = await request(app()).get(`${base}/ships`);
    expect(res.status).toBe(200);
    const { tasks } = res.body as { tasks: { shipSymbol: string; phase: string }[] };
    expect(tasks.map((t) => [t.shipSymbol, t.phase])).toEqual([
      ["A-1", "SURVEY"],
      ["B-1", "SELL"],
      ["C-1", "EXTRACT"],
    ]);
  });

  it("leaves out a ship with no task, which the single read answers with 404", async () => {
    await insert("A-1", "SURVEY", "2026-01-01T00:00:00Z");
    await insert("B-1", "SELL", "2026-01-01T00:00:00Z");
    const server = app();
    const bulk = await request(server).get(`${base}/ships`);
    const { tasks } = bulk.body as { tasks: { shipSymbol: string }[] };
    expect(tasks.map((t) => t.shipSymbol)).toEqual(["A-1", "B-1"]);
    expect((await request(server).get(`${base}/ships/C-1`)).status).toBe(404);
  });

  it("answers for each ship exactly what the single read answers", async () => {
    await insert("A-1", "SURVEY", "2026-01-01T00:00:00Z");
    await insert("B-1", "SELL", "2026-01-02T00:00:00Z");
    const server = app();
    const bulk = await request(server).get(`${base}/ships`);
    const { tasks } = bulk.body as { tasks: { shipSymbol: string }[] };
    expect(tasks).toHaveLength(2);
    for (const task of tasks) {
      const single = await request(server).get(`${base}/ships/${task.shipSymbol}`);
      expect(single.status).toBe(200);
      expect(task).toEqual((single.body as { task: unknown }).task);
    }
  });
});
