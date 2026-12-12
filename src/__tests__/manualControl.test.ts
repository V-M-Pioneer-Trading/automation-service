import request from "supertest";
import type { Express } from "express";
import type { Pool } from "pg";
import { createTestApp } from "../testSupport/createTestApp";
import { bearer, bearerWithoutScope, machineBearer, TEST_ACTOR } from "../testSupport/authTokens";
import { createPool, migrate } from "../db";
import { databaseUrl } from "../testSupport/databaseUrl";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Stub } from "../testSupport/stubServers";
import { FleetScheduler } from "../scheduler";

// meta#191: per-ship manual control. Take and back set the flag; the hand-control
// read is what fleet-service and agent-service ask before an operator's hand action.
describe("manual control routes", () => {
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
    // One stub stands in for all three upstreams: it records every call, so a test can assert there was none.
    upstream = await startStub(() => ({ status: 500, body: { error: { message: "no upstream call expected" } } }));
    apps = [];
  });

  afterEach(async () => {
    for (const a of apps) {
      await request(a).post(`${base}/abort`).set("Authorization", bearer());
      await (a.locals.stopBackgroundSchedulers as () => Promise<void>)();
    }
    await upstream.close();
  });

  const app = (on: Pool = pool): Express => {
    const a = createTestApp(on, undefined, {
      agentServiceUrl: upstream.url,
      fleetServiceUrl: upstream.url,
      navigationServiceUrl: upstream.url,
      miningShipSymbol: "MINING-1",
      schedulerIntervalMs: 100_000,
      replanIntervalMs: 300_000,
    });
    apps.push(a);
    return a;
  };

  const base = "/api/automation/v1/autopilot";

  interface TaskBody {
    task: { shipSymbol: string; manual: boolean; phase: string; updatedAt: string };
  }
  interface EventsBody {
    events: { type: string; detail: Record<string, unknown> }[];
  }

  const manualEvents = async (a: Express) =>
    ((await request(a).get(`${base}/events`)).body as EventsBody).events.filter((e) =>
      e.type.startsWith("ship_manual_control_")
    );

  const take = (a: Express, ship: string, auth = bearer()) =>
    request(a).post(`${base}/ships/${ship}/manual`).set("Authorization", auth).send({});
  const back = (a: Express, ship: string, auth = bearer()) =>
    request(a).post(`${base}/ships/${ship}/autopilot`).set("Authorization", auth).send({});

  describe("take and back", () => {
    it("take creates the row for a ship with none, sets manual, and logs one event", async () => {
      const a = app();
      const res = await take(a, "OTHER-7");
      expect(res.status).toBe(200);
      expect((res.body as TaskBody).task).toMatchObject({ shipSymbol: "OTHER-7", manual: true });
      expect(await manualEvents(a)).toEqual([
        expect.objectContaining({ type: "ship_manual_control_taken", detail: { shipSymbol: "OTHER-7", actor: TEST_ACTOR } }),
      ]);
    });

    it("take on an existing row keeps its task and sets manual", async () => {
      await pool.query(
        `INSERT INTO ship_task (ship_symbol, phase, asteroid_waypoint, updated_at) VALUES ('MINING-1', 'SURVEY', 'X1-BELT', now())`
      );
      const a = app();
      const res = await take(a, "MINING-1");
      expect(res.status).toBe(200);
      expect((res.body as TaskBody).task).toMatchObject({ manual: true, phase: "SURVEY" });
    });

    it("a second take is a no-op: 200, no second event", async () => {
      const a = app();
      expect((await take(a, "MINING-1")).status).toBe(200);
      const again = await take(a, "MINING-1");
      expect(again.status).toBe(200);
      expect((again.body as TaskBody).task.manual).toBe(true);
      expect(await manualEvents(a)).toHaveLength(1);
    });

    it("back clears manual, stamps updated_at, and logs one event; a second back logs none", async () => {
      await pool.query(
        `INSERT INTO ship_task (ship_symbol, phase, manual, updated_at) VALUES ('MINING-1', 'TRAVEL_TO_ASTEROID', true, '2026-01-01T00:00:00Z')`
      );
      const a = app();
      const res = await back(a, "MINING-1");
      expect(res.status).toBe(200);
      const { task } = res.body as TaskBody;
      expect(task.manual).toBe(false);
      // ship_idle measures from updated_at: the ship came back now, not on 2026-01-01.
      expect(new Date(task.updatedAt).getTime()).toBeGreaterThan(new Date("2026-01-01T00:00:00Z").getTime());
      expect((await back(a, "MINING-1")).status).toBe(200);
      const events = await manualEvents(a);
      expect(events).toEqual([
        expect.objectContaining({ type: "ship_manual_control_returned", detail: { shipSymbol: "MINING-1", actor: TEST_ACTOR } }),
      ]);
    });

    it("back on a ship with no row answers 404 and creates none", async () => {
      const a = app();
      const res = await back(a, "NOBODY-1");
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: { message: "no task for this ship yet" } });
      expect((await pool.query(`SELECT 1 FROM ship_task`)).rowCount).toBe(0);
      expect(await manualEvents(a)).toHaveLength(0);
    });

    it.each(["lower-case", "-LEADING", "A".repeat(65), "SHIP_1"])("rejects the symbol %s with 400", async (symbol) => {
      const a = app();
      expect((await take(a, encodeURIComponent(symbol))).status).toBe(400);
      expect((await back(a, encodeURIComponent(symbol))).status).toBe(400);
      expect((await pool.query(`SELECT 1 FROM ship_task`)).rowCount).toBe(0);
    });

    it("refuses an operator without fleet:control, the supervisor, and a machine holding fleet:control", async () => {
      const a = app();
      const callers = [
        bearerWithoutScope(),
        machineBearer(),
        // automation-service's own machine token holds fleet:control; only an operator may take or return a ship.
        bearer({ sub: "machine_automation", kind: "machine", scopes: ["fleet:control"] }),
      ];
      for (const auth of callers) {
        expect((await take(a, "MINING-1", auth)).status).toBe(403);
        expect((await back(a, "MINING-1", auth)).status).toBe(403);
      }
      expect((await pool.query(`SELECT 1 FROM ship_task`)).rowCount).toBe(0);
      expect(await manualEvents(a)).toHaveLength(0);
    });

    it("the flag survives a restart (a new app on the same database)", async () => {
      expect((await take(app(), "MINING-1")).status).toBe(200);
      const res = await request(app()).get(`${base}/ships/MINING-1`);
      expect((res.body as TaskBody).task.manual).toBe(true);
    });

    it("take waits for the fleet tick in flight, and only after the flag is written", async () => {
      // The race itself (a tick blocked mid-dispatch) is driven in manualScheduler.test.ts; this pins the route's order.
      const flagAtSettle: (boolean | undefined)[] = [];
      const settled = jest.spyOn(FleetScheduler.prototype, "settled").mockImplementation(async () => {
        flagAtSettle.push((await pool.query<{ manual: boolean }>(`SELECT manual FROM ship_task WHERE ship_symbol = 'MINING-1'`)).rows[0]?.manual);
      });
      try {
        const a = app();
        expect((await take(a, "MINING-1")).status).toBe(200);
        expect(flagAtSettle).toEqual([true]);
        // Back has nothing to wait for: it only lets the autopilot back in.
        expect((await back(a, "MINING-1")).status).toBe(200);
        expect(settled).toHaveBeenCalledTimes(1);
      } finally {
        settled.mockRestore();
      }
    });

    it("take while aborted, back, arm live: the stale contract task is not resumed and its contract is released", async () => {
      const a = app();
      await pool.query(
        `INSERT INTO contract (contract_id, trade_symbol, destination_waypoint, units_required, total_payment, status,
                               expected_profit, cycle_hours, travel_distance, procurement_market, evaluated_at)
         VALUES ('C-1', 'IRON_ORE', 'X1-DEST', 30, 10000, 'assigned', 5000, 1, 10, 'X1-MARKET', now())`
      );
      await pool.query(
        `INSERT INTO ship_task (ship_symbol, task_kind, phase, contract_id, trade_symbol, market_waypoint,
                                destination_waypoint, units_delivered, updated_at)
         VALUES ('MINING-1', 'contract', 'CONTRACT_DELIVER', 'C-1', 'IRON_ORE', 'X1-MARKET', 'X1-DEST', 10, now())`
      );
      await request(a).post(`${base}/arm`).set("Authorization", bearer()).send({ mode: "live" });
      await request(a).post(`${base}/abort`).set("Authorization", bearer()).send({});

      expect((await take(a, "MINING-1")).status).toBe(200);
      const returned = await back(a, "MINING-1");
      expect(returned.status).toBe(200);
      expect((returned.body as TaskBody & { task: { contractId: string | null } }).task.contractId).toBeNull();
      const contract = await pool.query<{ status: string; units_required: number }>(
        `SELECT status, units_required FROM contract WHERE contract_id = 'C-1'`
      );
      expect(contract.rows[0]).toEqual({ status: "accepted", units_required: 20 });
      const types = ((await request(a).get(`${base}/events`)).body as EventsBody).events.map((e) => e.type);
      expect(types.slice(0, 3)).toEqual(["ship_manual_control_returned", "manual_task_dropped", "ship_manual_control_taken"]);

      await request(a).post(`${base}/arm`).set("Authorization", bearer()).send({ mode: "live" });
      await (a.locals.forceFleetTick as () => Promise<void>)();
      // The tick found an idle ship and went to assign it (the stub upstream fails that); nothing resumed the contract.
      const row = await pool.query<{ contract_id: string | null; phase: string }>(`SELECT contract_id, phase FROM ship_task`);
      expect(row.rows).toEqual([{ contract_id: null, phase: "TRAVEL_TO_ASTEROID" }]);
      expect(upstream.calls.some((c) => c.url.includes("/deliver"))).toBe(false);
    });
  });

  describe("task reads carry manual", () => {
    it("defaults to false on both reads", async () => {
      await pool.query(`INSERT INTO ship_task (ship_symbol, phase, updated_at) VALUES ('A-1', 'SURVEY', now())`);
      const a = app();
      expect(((await request(a).get(`${base}/ships/A-1`)).body as TaskBody).task.manual).toBe(false);
      const all = (await request(a).get(`${base}/ships`)).body as { tasks: { manual: boolean }[] };
      expect(all.tasks.map((t) => t.manual)).toEqual([false]);
    });

    it("answers true on both reads once taken", async () => {
      const a = app();
      await take(a, "A-1");
      expect(((await request(a).get(`${base}/ships/A-1`)).body as TaskBody).task.manual).toBe(true);
      const all = (await request(a).get(`${base}/ships`)).body as { tasks: { manual: boolean }[] };
      expect(all.tasks.map((t) => t.manual)).toEqual([true]);
    });
  });

  describe("GET hand-control", () => {
    const handControl = (a: Express, ship: string) => request(a).get(`${base}/ships/${ship}/hand-control`);

    it("allows a ship with no row while disarmed, and creates no row", async () => {
      const a = app();
      const res = await handControl(a, "MINING-1");
      expect(res.status).toBe(200);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body).toEqual({ shipSymbol: "MINING-1", allowed: true, reason: null, manual: false, status: "disarmed", mode: null });
      expect((await pool.query(`SELECT 1 FROM ship_task`)).rowCount).toBe(0);
    });

    it("refuses a ship with no row while armed live, with the exact reason", async () => {
      const a = app();
      expect((await request(a).post(`${base}/arm`).set("Authorization", bearer()).send({ mode: "live" })).status).toBe(200);
      const res = await handControl(a, "OTHER-7");
      expect(res.body).toEqual({
        shipSymbol: "OTHER-7",
        allowed: false,
        reason: "On autopilot (armed, live). Take manual control of OTHER-7 first.",
        manual: false,
        status: "armed",
        mode: "live",
      });
      expect((await pool.query(`SELECT 1 FROM ship_task`)).rowCount).toBe(0);
    });

    it("refuses while paused live, allows once the ship is manual", async () => {
      const a = app();
      await request(a).post(`${base}/arm`).set("Authorization", bearer()).send({ mode: "live" });
      await request(a).post(`${base}/pause`).set("Authorization", bearer()).send({});
      expect((await handControl(a, "MINING-1")).body).toMatchObject({
        allowed: false,
        reason: "On autopilot (paused, live). Take manual control of MINING-1 first.",
      });
      await take(a, "MINING-1");
      expect((await handControl(a, "MINING-1")).body).toMatchObject({ allowed: true, reason: null, manual: true, status: "paused" });
    });

    it("allows in shadow mode", async () => {
      const a = app();
      await request(a).post(`${base}/arm`).set("Authorization", bearer()).send({ mode: "shadow" });
      expect((await handControl(a, "MINING-1")).body).toMatchObject({ allowed: true, status: "armed", mode: "shadow" });
    });

    it("makes no upstream call", async () => {
      const a = app();
      await request(a).post(`${base}/arm`).set("Authorization", bearer()).send({ mode: "live" });
      await take(a, "MINING-1");
      await handControl(a, "MINING-1");
      await handControl(a, "OTHER-7");
      expect(upstream.calls).toHaveLength(0);
    });

    it("waits for the lifecycle restore rather than answering disarmed", async () => {
      await request(app()).post(`${base}/arm`).set("Authorization", bearer()).send({ mode: "live" });

      // The next process's restore reads autopilot_state FOR UPDATE; hold that read until the gate opens.
      let open = (): void => undefined;
      const gate = new Promise<void>((resolve) => (open = resolve));
      const second = app(gatedPool(pool, (sql) => sql.includes("FROM autopilot_state FOR UPDATE"), gate));

      let answered = false;
      const pending = handControl(second, "MINING-1").then((res) => {
        answered = true;
        return res;
      });
      // Drain the event loop a few times: the request reaches the handler, the restore is still held.
      for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
      expect(answered).toBe(false);

      open();
      const res = await pending;
      // Restored armed live → armed shadow (Q29). Not waiting would have answered "disarmed".
      expect(res.body).toMatchObject({ status: "armed", mode: "shadow", allowed: true });
    });
  });

  describe("without a fleet scheduler", () => {
    it("answers 404 on take, back and the hand-control read", async () => {
      const a = createTestApp(pool);
      apps.push(a);
      expect((await request(a).post(`${base}/ships/MINING-1/manual`).set("Authorization", bearer()).send({})).status).toBe(404);
      expect((await request(a).post(`${base}/ships/MINING-1/autopilot`).set("Authorization", bearer()).send({})).status).toBe(404);
      expect((await request(a).get(`${base}/ships/MINING-1/hand-control`)).status).toBe(404);
      expect((await pool.query(`SELECT 1 FROM ship_task`)).rowCount).toBe(0);
    });
  });
});

type LooseFn = (...args: unknown[]) => unknown;

/** A Pool whose queries matching `held` wait for `gate` first, on the pool and on connect()ed clients alike. */
function gatedPool(target: Pool, held: (sql: string) => boolean, gate: Promise<void>): Pool {
  const gated =
    (query: LooseFn) =>
    async (...args: unknown[]) => {
      if (typeof args[0] === "string" && held(args[0])) await gate;
      return query(...args);
    };
  return new Proxy(target, {
    get(t, prop, receiver) {
      if (prop === "query") return gated(t.query.bind(t));
      if (prop === "connect") {
        return async () => {
          const client = await t.connect();
          return new Proxy(client, {
            get(c, cprop, creceiver) {
              if (cprop === "query") return gated(c.query.bind(c));
              return Reflect.get(c, cprop, creceiver) as unknown;
            },
          });
        };
      }
      return Reflect.get(t, prop, receiver) as unknown;
    },
  });
}
