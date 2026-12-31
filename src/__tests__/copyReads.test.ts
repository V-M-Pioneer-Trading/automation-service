import http from "http";
import type { AddressInfo } from "net";
import type { Pool } from "pg";
import request from "supertest";
import { createPool, migrate } from "../db";
import { forceAnomalyTick, forceCopyReconcileTick, forceFleetTick } from "../testSupport/appHooks";
import { bearer } from "../testSupport/authTokens";
import { createTestApp } from "../testSupport/createTestApp";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { resetDatabase } from "../testSupport/resetDatabase";

/**
 * meta#297, automation side: every read of ships, contracts and the agent is
 * answered from agent-service's stored copy, and the armed autopilot, the
 * anomaly checks and the reconcile clock together send nothing to the game
 * but the reconciles the timer is owed. The stubs count every request by path.
 */

const SHIP = {
  symbol: "MINING-1",
  nav: { systemSymbol: "X1-TEST", waypointSymbol: "X1-TEST-MARKET", status: "DOCKED", route: { arrival: "2026-01-01T00:00:00Z" } },
  cooldown: { expiration: null },
  fuel: { current: 100, capacity: 100 },
  cargo: { units: 0, capacity: 1, inventory: [] },
};

interface Call {
  method: string;
  path: string;
}

function stubServer(handler: (call: Call, res: http.ServerResponse) => void) {
  const calls: Call[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const call = { method: req.method ?? "", path: req.url ?? "" };
      calls.push(call);
      handler(call, res);
    });
  });
  return { server, calls };
}

const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

const urlOf = (server: http.Server) => `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;

describe("reads from the stored copy (meta#297)", () => {
  let pool: Pool;
  let clock: FakeClock;
  let copy: { last: string | null; latest: number; rows: unknown[] };
  let agent: ReturnType<typeof stubServer>;
  let fleet: ReturnType<typeof stubServer>;
  let nav: ReturnType<typeof stubServer>;
  const apps: ReturnType<typeof createTestApp>[] = [];

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });
  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await resetDatabase(pool);
    clock = new FakeClock(new Date("2026-01-01T00:00:00Z"));
    copy = { last: null, latest: 0, rows: [] };
    agent = stubServer((call, res) => {
      const key = `${call.method} ${call.path.split("?")[0]}`;
      switch (key) {
        case "GET /copy":
          { json(res, 200, { lastReconciledAt: copy.last, reconciling: false, startedAt: "2026-01-01T00:00:00Z", latestDifferenceId: copy.latest }); return; }
        case "POST /copy/reconcile":
          copy.last = clock.now().toISOString();
          { json(res, 200, { lastReconciledAt: copy.last }); return; }
        case "GET /copy/differences":
          { json(res, 200, copy.rows); return; }
        case "GET /copy/agent":
          { json(res, 200, { credits: 100_000 }); return; }
        case "GET /copy/ships": // the fleet read, once per tick (meta#198)
          { json(res, 200, [SHIP]); return; }
        case "GET /copy/ships/MINING-1":
          { json(res, 200, SHIP); return; }
        case "GET /copy/contracts":
          { json(res, 200, []); return; }
        default:
          { json(res, 404, { error: "not found" }); return; }
      }
    });
    fleet = stubServer((_call, res) => { json(res, 200, { data: {} }); });
    nav = stubServer((call, res) => {
      if (call.path === "/systems") { json(res, 200, { data: [{ symbol: "X1-TEST", charted: true }], total: 1 }); return; } // meta#198
      if (call.path !== "/systems/X1-TEST/waypoints") {
        json(res, 404, { error: "unhandled" });
        return;
      }
      json(res, 200, {
        data: [
          { symbol: "X1-TEST-MARKET", type: "PLANET", x: 0, y: 0, traits: [{ symbol: "MARKETPLACE" }] },
          { symbol: "X1-TEST-BELT", type: "ASTEROID_FIELD", x: 10, y: 0, traits: [] },
        ],
      });
    });
    await Promise.all([agent, fleet, nav].map((s) => new Promise<void>((r) => s.server.listen(0, r))));
  });

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((a) => request(a).post("/api/automation/v1/autopilot/abort").set("Authorization", bearer())));
    await Promise.all([agent, fleet, nav].map((s) => new Promise<void>((r) => s.server.close(() => { r(); }))));
  });

  const app = () => {
    const a = createTestApp(
      pool,
      clock,
      {
        agentServiceUrl: urlOf(agent.server),
        fleetServiceUrl: urlOf(fleet.server),
        navigationServiceUrl: urlOf(nav.server),
        marketServiceUrl: urlOf(nav.server),
        schedulerIntervalMs: 3_600_000, // every tick is forced
        replanIntervalMs: 3_600_000,
      },
      { intervalMs: 3_600_000 }
    );
    apps.push(a);
    return a;
  };

  const tally = (calls: Call[]): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const c of calls) {
      const key = `${c.method} ${c.path.split("?")[0]}`;
      out[key] = (out[key] ?? 0) + 1;
    }
    return out;
  };

  it("ten minutes with the autopilot armed in shadow send the game nothing but the reconciles the timer is owed", async () => {
    const gateway = app();
    await request(gateway).post("/api/automation/v1/autopilot/arm").set("Authorization", bearer()).send({ mode: "shadow" });

    // A scheduler tick and an anomaly check every 5 s, the reconcile check every minute, for ten minutes.
    for (let i = 0; i <= 120; i++) {
      if (i % 12 === 0) await forceCopyReconcileTick(gateway);
      await forceFleetTick(gateway);
      await forceAnomalyTick(gateway);
      clock.advance(5_000);
    }

    const agentCalls = tally(agent.calls);
    console.log("copy reads, ten simulated minutes:", JSON.stringify({ agent: agentCalls, fleet: tally(fleet.calls), navigation: tally(nav.calls) }));

    // Every request agent-service saw is a read of the copy or the owed reconcile; none of the old live reads.
    for (const key of Object.keys(agentCalls)) {
      expect(key).toMatch(/^(GET \/copy(\/(agent|contracts|ships|ships\/MINING-1|differences))?|GET \/earnings|POST \/copy\/reconcile)$/);
    }
    // Start at minute 0, then the timer at 5 and 10: three, no more.
    expect(agentCalls["POST /copy/reconcile"]).toBe(3);
    // Shadow dispatches nothing: no action reaches fleet-service.
    expect(fleet.calls).toEqual([]);
    // The reads did happen, from the copy (shadow ticks do not discover contracts; the idle live tick is pinned in contract.test.ts).
    expect(agentCalls["GET /copy/ships"]).toBeGreaterThan(0);
    expect(agent.calls.filter((c) => c.method !== "GET" && c.path !== "/copy/reconcile")).toEqual([]);
  }, 60_000);

  it("a difference the reconcile found reaches the digest as one copy_difference anomaly naming the ship and the field", async () => {
    const gateway = app();
    await forceAnomalyTick(gateway); // the first start: the cursor begins at agent-service's newest id
    copy.latest = 1;
    copy.rows = [{ id: 1, detectedAt: "2026-01-01T00:00:00.000Z", kind: "ship", subject: "MINING-1", fields: ["cargo"] }];
    await forceAnomalyTick(gateway);
    copy.rows = []; // the next pull has no new row
    await forceAnomalyTick(gateway);

    const res = await request(gateway).get("/api/automation/v1/anomalies/digest?windowMinutes=60");
    const found = (res.body as { anomalies: { type: string; detail: Record<string, unknown> }[] }).anomalies.filter((a) => a.type === "copy_difference");
    expect(found).toHaveLength(1);
    expect(found[0].detail).toMatchObject({ kind: "ship", subject: "MINING-1", fields: ["cargo"] });
    expect(agent.calls.filter((c) => c.method === "POST")).toEqual([]); // an anomaly never triggers a reconcile
  });
});
