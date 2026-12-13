import { forceFleetTick } from "../testSupport/appHooks";
import http from "http";
import type { AddressInfo } from "net";
import request from "supertest";
import type { Pool } from "pg";
import { FakeClock } from "../testSupport/fakeClock";
import { createTestApp } from "../testSupport/createTestApp";
import { bearer } from "../testSupport/authTokens";
import { createPool, migrate } from "../db";
import { resetDatabase } from "../testSupport/resetDatabase";
import { databaseUrl } from "../testSupport/databaseUrl";

interface ShadowEvent {
  type: string;
  detail: { chosen?: string };
}

function makeShip(overrides: Record<string, unknown> = {}) {
  return {
    symbol: "MINING-1",
    nav: {
      systemSymbol: "X1-TEST",
      waypointSymbol: "X1-TEST-MARKET",
      status: "DOCKED",
      route: { arrival: "2026-01-01T00:00:00Z" },
    },
    cooldown: { expiration: null },
    fuel: { current: 100, capacity: 100 },
    cargo: { units: 0, capacity: 1, inventory: [] as { symbol: string; units: number }[] },
    ...overrides,
  };
}

function startStubServer(handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void) {
  const calls: { method: string; url: string; body: string }[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer | string) => (body += String(c)));
    req.on("end", () => {
      calls.push({ method: req.method ?? "", url: req.url ?? "", body });
      handler(req, body, res);
    });
  });
  return { server, calls };
}

const respondJson = (res: http.ServerResponse, status: number, data: unknown) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
};

describe("automation-service shadow mode (meta#21)", () => {
  let pool: Pool;
  let clock: FakeClock;

  let agent: ReturnType<typeof startStubServer>;
  let fleet: ReturnType<typeof startStubServer>;
  let nav: ReturnType<typeof startStubServer>;
  let agentUrl: string, fleetUrl: string, navUrl: string;

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    // Scouting off: shadow mode is about logging-without-dispatch, and these
    // cases assert the mining target it would have chosen.
    await resetDatabase(pool);
    clock = new FakeClock(new Date("2026-01-01T00:00:00Z"));

    agent = startStubServer((req, _body, res) => {
      if (req.url === "/copy/agent" && req.method === "GET") {
        respondJson(res, 200, { credits: 100_000 });
        return;
      }
      if (req.url === "/copy/ships/MINING-1" && req.method === "GET") {
        respondJson(res, 200, makeShip());
        return;
      }
      if (req.url === "/copy/contracts" && req.method === "GET") {
        respondJson(res, 200, []); // no contracts in this suite — mining-only fixtures
        return;
      }
      respondJson(res, 404, { error: "not found" });
    });

    fleet = startStubServer((_req, _body, res) => { respondJson(res, 200, { data: { agent: {} } }); });

    nav = startStubServer((req, _body, res) => {
      if (req.url === "/systems/X1-TEST/waypoints") {
        respondJson(res, 200, {
          data: [
            { symbol: "X1-TEST-MARKET", type: "PLANET", x: 0, y: 0, traits: [{ symbol: "MARKETPLACE" }] },
            { symbol: "X1-TEST-BELT", type: "ASTEROID_FIELD", x: 10, y: 0, traits: [] },
          ],
        });
      } else {
        respondJson(res, 404, { error: "unhandled: " + String(req.url) });
      }
    });

    await Promise.all([
      new Promise<void>((r) => agent.server.listen(0, r)),
      new Promise<void>((r) => fleet.server.listen(0, r)),
      new Promise<void>((r) => nav.server.listen(0, r)),
    ]);
    agentUrl = `http://127.0.0.1:${String((agent.server.address() as AddressInfo).port)}`;
    fleetUrl = `http://127.0.0.1:${String((fleet.server.address() as AddressInfo).port)}`;
    navUrl = `http://127.0.0.1:${String((nav.server.address() as AddressInfo).port)}`;
  });

  let gateways: ReturnType<typeof createTestApp>[] = [];

  afterEach(async () => {
    await Promise.all(gateways.map((g) => request(g).post("/api/automation/v1/autopilot/abort").set("Authorization", bearer())));
    gateways = [];
    await Promise.all([
      new Promise<void>((r) => agent.server.close(() => { r(); })),
      new Promise<void>((r) => fleet.server.close(() => { r(); })),
      new Promise<void>((r) => nav.server.close(() => { r(); })),
    ]);
  });

  const app = () => {
    const gateway = createTestApp(pool, clock, {
      agentServiceUrl: agentUrl,
      fleetServiceUrl: fleetUrl,
      navigationServiceUrl: navUrl,
      miningShipSymbol: "MINING-1",
      schedulerIntervalMs: 100_000, // never fires on its own; forceFleetTick drives every tick
      replanIntervalMs: 300_000,
    });
    gateways.push(gateway);
    return gateway;
  };

  /** Run the fleet loop exactly `times`, in place of sleeping and hoping. */
  const tick = async (gateway: ReturnType<typeof createTestApp>, times = 1) => {
    for (let t = 0; t < times; t++) await forceFleetTick(gateway);
  };

  it("rejects an arm with an unrecognized mode", async () => {
    const gateway = app();
    const res = await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({ mode: "sneaky" });
    expect(res.status).toBe(400);
  });

  it("arms in shadow mode, reports it on status, and logs planner decisions without any fleet-service call", async () => {
    const gateway = app();
    const armRes = await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({ mode: "shadow" });
    expect(armRes.body).toEqual({ status: "armed", mode: "shadow" });

    const statusRes = await request(gateway).get("/api/automation/v1/autopilot/status");
    expect(statusRes.body).toEqual({ status: "armed", mode: "shadow" });

    const armedEventRes = await request(gateway).get("/api/automation/v1/autopilot/events?limit=1");
    expect((armedEventRes.body as { events: unknown[] }).events[0]).toMatchObject({ type: "armed", detail: { mode: "shadow" } }); // persisted, not just echoed in the HTTP response

    let shadowEvents = 0;
    for (let t = 0; t < 200 && shadowEvents < 2; t++) {
      const eventsRes = await request(gateway).get("/api/automation/v1/autopilot/events?limit=100");
      shadowEvents = (eventsRes.body as { events: ShadowEvent[] }).events.filter((e) => e.type === "planner_shadow_assignment").length;
      if (shadowEvents < 2) await forceFleetTick(gateway);
    }
    expect(shadowEvents).toBeGreaterThanOrEqual(2); // the cycle replays every tick, not just once

    const eventsRes = await request(gateway).get("/api/automation/v1/autopilot/events?limit=100");
    const shadowEvent = (eventsRes.body as { events: ShadowEvent[] }).events.find((e) => e.type === "planner_shadow_assignment");
    expect(shadowEvent?.detail.chosen).toBe("X1-TEST-BELT"); // full scoring inputs, same shape as live's planner_assignment

    // No ship_task row was ever created or mutated — shadow mode never assigns for real.
    const taskRes = await request(gateway).get("/api/automation/v1/autopilot/ships/MINING-1");
    expect(taskRes.status).toBe(404);

    // Never any ship-action call to fleet-service.
    expect(fleet.calls).toHaveLength(0);
  }, 10_000);

  it("dispatches for real once switched from shadow to live via an explicit re-arm", async () => {
    const gateway = app();
    await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({ mode: "shadow" });

    // Real ticks, not a sleep: this asserts shadow mode *ran and dispatched
    // nothing*. Sleeping on a loop that never fires asserts nothing at all —
    // it passed even with the shadow-mode guard removed entirely.
    await tick(gateway, 6);
    expect(fleet.calls).toHaveLength(0);

    const reArmRes = await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({ mode: "live" });
    expect(reArmRes.body).toEqual({ status: "armed", mode: "live" });

    for (let t = 0; t < 200 && fleet.calls.length === 0; t++) {
      await forceFleetTick(gateway);
    }
    // Live mode really does dispatch a ship-action call — specifically the
    // orbit dispatch toward the newly (live-)assigned target, not just any
    // request landing on the fleet stub.
    expect(fleet.calls[0]).toMatchObject({ method: "POST", url: "/ships/MINING-1/orbit" });
  }, 10_000);

  it("defaults to live mode when no mode is specified, preserving pre-meta#21 behavior", async () => {
    const gateway = app();
    const armRes = await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({});
    expect((armRes.body as { mode: string }).mode).toBe("live");
  });
});
