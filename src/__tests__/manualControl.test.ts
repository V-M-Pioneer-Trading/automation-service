import http from "http";
import type { AddressInfo } from "net";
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
import { copyShipBody, isCopyShipRead } from "../testSupport/copyShips";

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
      marketServiceUrl: upstream.url,
      schedulerIntervalMs: 100_000,
      replanIntervalMs: 300_000,
    });
    apps.push(a);
    return a;
  };

  const base = "/api/automation/v1/autopilot";

  interface TaskBody {
    task: {
      shipSymbol: string;
      manual: boolean;
      phase: string;
      updatedAt: string;
      contractId?: string | null;
      asteroidWaypoint?: string | null;
      unitsDelivered?: number;
    };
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

    it("take on an existing row drops its task and sets manual (meta#289)", async () => {
      await pool.query(
        `INSERT INTO ship_task (ship_symbol, phase, asteroid_waypoint, updated_at) VALUES ('MINING-1', 'SURVEY', 'X1-BELT', now())`
      );
      const a = app();
      const res = await take(a, "MINING-1");
      expect(res.status).toBe(200);
      expect((res.body as TaskBody).task).toMatchObject({ manual: true, phase: "TRAVEL_TO_ASTEROID", asteroidWaypoint: null });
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
      const droppedAtSettle: number[] = [];
      const settled = jest.spyOn(FleetScheduler.prototype, "settled").mockImplementation(async () => {
        flagAtSettle.push((await pool.query<{ manual: boolean }>(`SELECT manual FROM ship_task WHERE ship_symbol = 'MINING-1'`)).rows[0]?.manual);
        droppedAtSettle.push((await pool.query(`SELECT 1 FROM event_log WHERE type = 'manual_task_dropped'`)).rowCount ?? -1);
      });
      try {
        const a = app();
        await pool.query(
          `INSERT INTO ship_task (ship_symbol, phase, asteroid_waypoint, updated_at) VALUES ('MINING-1', 'SURVEY', 'X1-BELT', now())`
        );
        expect((await take(a, "MINING-1")).status).toBe(200);
        expect(flagAtSettle).toEqual([true]);
        // The drop comes after settled() (meta#289): a tick in flight saves unchecked, so a drop before it would be undone.
        expect(droppedAtSettle).toEqual([0]);
        expect((await pool.query(`SELECT 1 FROM event_log WHERE type = 'manual_task_dropped'`)).rowCount).toBe(1);
        // Back waits too, before it drops anything or clears the flag.
        expect((await back(a, "MINING-1")).status).toBe(200);
        expect(settled).toHaveBeenCalledTimes(2);
        expect(flagAtSettle).toEqual([true, true]);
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
      // Take dropped the task (meta#289); put it back on the manual row, as a take that ran no drop would have left it,
      // so back's own drop stays covered.
      await pool.query(`UPDATE contract SET status = 'assigned', units_required = 30 WHERE contract_id = 'C-1'`);
      await pool.query(
        `UPDATE ship_task SET task_kind = 'contract', phase = 'CONTRACT_DELIVER', contract_id = 'C-1', trade_symbol = 'IRON_ORE',
                market_waypoint = 'X1-MARKET', destination_waypoint = 'X1-DEST', units_delivered = 10 WHERE ship_symbol = 'MINING-1'`
      );
      const returned = await back(a, "MINING-1");
      expect(returned.status).toBe(200);
      expect((returned.body as TaskBody & { task: { contractId: string | null } }).task.contractId).toBeNull();
      const contract = await pool.query<{ status: string; units_required: number }>(
        `SELECT status, units_required FROM contract WHERE contract_id = 'C-1'`
      );
      expect(contract.rows[0]).toEqual({ status: "accepted", units_required: 20 });
      const types = ((await request(a).get(`${base}/events`)).body as EventsBody).events.map((e) => e.type);
      expect(types.slice(0, 4)).toEqual([
        "ship_manual_control_returned",
        "manual_task_dropped",
        "manual_task_dropped",
        "ship_manual_control_taken",
      ]);

      await request(a).post(`${base}/arm`).set("Authorization", bearer()).send({ mode: "live" });
      await (a.locals.forceFleetTick as () => Promise<void>)();
      // The tick found an idle ship and went to assign it (the stub upstream fails that); nothing resumed the contract.
      const row = await pool.query<{ contract_id: string | null; phase: string }>(`SELECT contract_id, phase FROM ship_task`);
      expect(row.rows).toEqual([{ contract_id: null, phase: "TRAVEL_TO_ASTEROID" }]);
      expect(upstream.calls.some((c) => c.url.includes("/deliver"))).toBe(false);
    });

    it("back waits for a tick held mid-deliver: the drop sees its result, the contract is released once", async () => {
      // One upstream for all three services: the ship sits docked at the destination with 10 of the good aboard, and
      // the deliver call is held until the test releases it. Anything else answers 500, which would fail the tick.
      let deliverReached = (): void => undefined;
      const reached = new Promise<void>((resolve) => (deliverReached = resolve));
      let releaseDeliver = (): void => undefined;
      const held = new Promise<void>((resolve) => (releaseDeliver = resolve));
      const holding = http.createServer((req, res) => {
        const json = (status: number, body: unknown) => {
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify(body));
        };
        req.resume();
        if (isCopyShipRead(req.method, req.url, "MINING-1")) {
          json(200, copyShipBody(req.url, {
            symbol: "MINING-1",
            nav: { systemSymbol: "X1", waypointSymbol: "X1-DEST", status: "DOCKED", route: { arrival: new Date(0).toISOString() } },
            cooldown: { expiration: null },
            fuel: { current: 100, capacity: 100 },
            cargo: { units: 10, capacity: 40, inventory: [{ symbol: "IRON_ORE", units: 10 }] },
          }));
        } else if (req.method === "POST" && req.url === "/contracts/C-1/deliver") {
          deliverReached();
          void held.then(() => { json(200, { data: { contract: {} } }); });
        } else {
          json(500, { error: { message: `no call expected: ${String(req.method)} ${String(req.url)}` } });
        }
      });
      await new Promise<void>((resolve) => holding.listen(0, "127.0.0.1", resolve));
      const url = `http://127.0.0.1:${String((holding.address() as AddressInfo).port)}`;
      try {
        const a = createTestApp(pool, undefined, {
          agentServiceUrl: url,
          fleetServiceUrl: url,
          navigationServiceUrl: url,
          marketServiceUrl: url,
          schedulerIntervalMs: 100_000,
          replanIntervalMs: 300_000,
        });
        apps.push(a);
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
        expect((await request(a).post(`${base}/arm`).set("Authorization", bearer()).send({ mode: "live" })).status).toBe(200);

        // The tick reads the ship as not manual and blocks in deliver.
        const tick = (a.locals.forceFleetTick as () => Promise<void>)();
        await reached;

        // Take commits the flag, then waits in settled(); its first settled() call says the flag is written.
        let flagWritten = (): void => undefined;
        const written = new Promise<void>((resolve) => (flagWritten = resolve));
        const original = Object.getOwnPropertyDescriptor(FleetScheduler.prototype, "settled")?.value as (this: FleetScheduler) => Promise<void>;
        const settled = jest.spyOn(FleetScheduler.prototype, "settled").mockImplementation(function (this: FleetScheduler) {
          flagWritten();
          return original.call(this);
        });
        try {
          // supertest sends only once the request is awaited or then()ed: start it now.
          const taking = take(a, "MINING-1").then((res) => res);
          await written;

          // A second operator returns the ship while the tick is still held.
          let backAnswered = false;
          const returning = back(a, "MINING-1").then((res) => {
            backAnswered = true;
            return res;
          });
          for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
          expect(backAnswered).toBe(false);

          releaseDeliver();
          await tick;
          expect((await taking).status).toBe(200);
          expect((await returning).status).toBe(200);
        } finally {
          settled.mockRestore();
        }

        // The tick delivered 10 more (20 in all); back dropped that result and released the contract once: 30 - 20.
        const contract = await pool.query<{ status: string; units_required: number }>(
          `SELECT status, units_required FROM contract WHERE contract_id = 'C-1'`
        );
        expect(contract.rows[0]).toEqual({ status: "accepted", units_required: 10 });
        const row = await pool.query<{ contract_id: string | null; manual: boolean; units_delivered: number }>(
          `SELECT contract_id, manual, units_delivered FROM ship_task WHERE ship_symbol = 'MINING-1'`
        );
        expect(row.rows).toEqual([{ contract_id: null, manual: false, units_delivered: 0 }]);
        const dropped = ((await request(a).get(`${base}/events`)).body as EventsBody).events.filter((e) => e.type === "manual_task_dropped");
        expect(dropped).toHaveLength(1);
      } finally {
        releaseDeliver();
        holding.closeAllConnections();
        await new Promise<void>((resolve) => holding.close(() => { resolve(); }));
      }
    });
  });

  // meta#289: take drops the task inside the call, in every mode, so both task reads show the ship idle at once.
  describe("take drops the task (meta#289)", () => {
    const seedContractTask = async (): Promise<void> => {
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
    };
    const contractRow = async () =>
      (await pool.query<{ status: string; units_required: number }>(`SELECT status, units_required FROM contract WHERE contract_id = 'C-1'`)).rows[0];
    const droppedCount = async (a: Express) =>
      ((await request(a).get(`${base}/events`)).body as EventsBody).events.filter((e) => e.type === "manual_task_dropped").length;
    const arm = (a: Express, mode: "live" | "shadow") => request(a).post(`${base}/arm`).set("Authorization", bearer()).send({ mode });
    const pause = (a: Express) => request(a).post(`${base}/pause`).set("Authorization", bearer()).send({});

    it.each([
      ["live, armed", async (a: Express) => { await arm(a, "live"); }],
      ["live, paused", async (a: Express) => { await arm(a, "live"); await pause(a); }],
      ["shadow, armed", async (a: Express) => { await arm(a, "shadow"); }],
      ["disarmed", () => Promise.resolve()],
    ])("%s: both reads show the ship idle and manual right after take, the contract released once", async (_name, setup) => {
      const a = app();
      await seedContractTask();
      await setup(a);

      const res = await take(a, "MINING-1");
      expect(res.status).toBe(200);
      expect((res.body as TaskBody).task).toMatchObject({ manual: true, contractId: null, asteroidWaypoint: null, unitsDelivered: 0 });
      const single = (await request(a).get(`${base}/ships/MINING-1`)).body as TaskBody;
      expect(single.task).toMatchObject({ manual: true, contractId: null, asteroidWaypoint: null, unitsDelivered: 0 });
      const all = (await request(a).get(`${base}/ships`)).body as { tasks: TaskBody["task"][] };
      expect(all.tasks).toEqual([expect.objectContaining({ shipSymbol: "MINING-1", manual: true, contractId: null, unitsDelivered: 0 })]);
      expect(await contractRow()).toEqual({ status: "accepted", units_required: 20 });
      expect(await droppedCount(a)).toBe(1);
      // The take and its drop are database-only; the only calls are the two task reads' stored-copy reads for `unable` (meta#355), which fail open here.
      expect(upstream.calls.map((c) => c.url)).toEqual(["/copy/ships/MINING-1", "/copy/ships"]);
    });

    it("a second take is a no-op: no second drop, no second taken event, units owed unchanged", async () => {
      const a = app();
      await seedContractTask();
      expect((await take(a, "MINING-1")).status).toBe(200);
      const again = await take(a, "MINING-1");
      expect(again.status).toBe(200);
      expect(await contractRow()).toEqual({ status: "accepted", units_required: 20 });
      expect(await droppedCount(a)).toBe(1);
      expect(await manualEvents(a)).toHaveLength(1);
    });

    it("a repeat take heals a take whose drop never ran", async () => {
      const a = app();
      await seedContractTask();
      expect((await take(a, "MINING-1")).status).toBe(200);
      // As a crash between the flag and the drop would have left it.
      await pool.query(`UPDATE contract SET status = 'assigned', units_required = 30 WHERE contract_id = 'C-1'`);
      await pool.query(
        `UPDATE ship_task SET task_kind = 'contract', phase = 'CONTRACT_DELIVER', contract_id = 'C-1', units_delivered = 10 WHERE ship_symbol = 'MINING-1'`
      );
      const again = await take(a, "MINING-1");
      expect((again.body as TaskBody).task).toMatchObject({ manual: true, contractId: null });
      expect(await contractRow()).toEqual({ status: "accepted", units_required: 20 });
      expect(await droppedCount(a)).toBe(2);
      expect(await manualEvents(a)).toHaveLength(1);
    });

    it("take, then arm live and tick: the scheduler finds the row idle, still one drop and one release", async () => {
      const a = app();
      await seedContractTask();
      expect((await take(a, "MINING-1")).status).toBe(200);
      expect((await arm(a, "live")).status).toBe(200);
      await (a.locals.forceFleetTick as () => Promise<void>)();
      expect(await contractRow()).toEqual({ status: "accepted", units_required: 20 });
      expect(await droppedCount(a)).toBe(1);
      expect(upstream.calls.map((c) => c.url)).toEqual(["/copy/ships"]); // the tick's fleet read only (meta#198), nothing for the manual ship
    });

    it("take waits for a tick held mid-deliver: its units are subtracted once, the row is idle, one drop", async () => {
      // Same harness as 'back waits for a tick held mid-deliver': the ship is docked at the destination with 10 aboard
      // and the deliver call is held until the test releases it.
      let deliverReached = (): void => undefined;
      const reached = new Promise<void>((resolve) => (deliverReached = resolve));
      let releaseDeliver = (): void => undefined;
      const held = new Promise<void>((resolve) => (releaseDeliver = resolve));
      const holding = http.createServer((req, res) => {
        const json = (status: number, body: unknown) => {
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify(body));
        };
        req.resume();
        if (isCopyShipRead(req.method, req.url, "MINING-1")) {
          json(200, copyShipBody(req.url, {
            symbol: "MINING-1",
            nav: { systemSymbol: "X1", waypointSymbol: "X1-DEST", status: "DOCKED", route: { arrival: new Date(0).toISOString() } },
            cooldown: { expiration: null },
            fuel: { current: 100, capacity: 100 },
            cargo: { units: 10, capacity: 40, inventory: [{ symbol: "IRON_ORE", units: 10 }] },
          }));
        } else if (req.method === "POST" && req.url === "/contracts/C-1/deliver") {
          deliverReached();
          void held.then(() => { json(200, { data: { contract: {} } }); });
        } else {
          json(500, { error: { message: `no call expected: ${String(req.method)} ${String(req.url)}` } });
        }
      });
      await new Promise<void>((resolve) => holding.listen(0, "127.0.0.1", resolve));
      const url = `http://127.0.0.1:${String((holding.address() as AddressInfo).port)}`;
      try {
        const a = createTestApp(pool, undefined, {
          agentServiceUrl: url,
          fleetServiceUrl: url,
          navigationServiceUrl: url,
          marketServiceUrl: url,
          schedulerIntervalMs: 100_000,
          replanIntervalMs: 300_000,
        });
        apps.push(a);
        await seedContractTask();
        expect((await arm(a, "live")).status).toBe(200);

        const tick = (a.locals.forceFleetTick as () => Promise<void>)();
        await reached;

        let flagWritten = (): void => undefined;
        const written = new Promise<void>((resolve) => (flagWritten = resolve));
        const original = Object.getOwnPropertyDescriptor(FleetScheduler.prototype, "settled")?.value as (this: FleetScheduler) => Promise<void>;
        const settled = jest.spyOn(FleetScheduler.prototype, "settled").mockImplementation(function (this: FleetScheduler) {
          flagWritten();
          return original.call(this);
        });
        try {
          let takeAnswered = false;
          const taking = take(a, "MINING-1").then((res) => {
            takeAnswered = true;
            return res;
          });
          await written;
          for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
          expect(takeAnswered).toBe(false);

          releaseDeliver();
          await tick;
          const res = await taking;
          expect(res.status).toBe(200);
          expect((res.body as TaskBody).task).toMatchObject({ manual: true, contractId: null, unitsDelivered: 0 });
        } finally {
          settled.mockRestore();
        }

        // The tick delivered 10 more (20 in all); the drop after it saw that and released once: 30 - 20.
        expect(await contractRow()).toEqual({ status: "accepted", units_required: 10 });
        const row = await pool.query<{ contract_id: string | null; manual: boolean; units_delivered: number }>(
          `SELECT contract_id, manual, units_delivered FROM ship_task WHERE ship_symbol = 'MINING-1'`
        );
        expect(row.rows).toEqual([{ contract_id: null, manual: true, units_delivered: 0 }]);
        expect(await droppedCount(a)).toBe(1);
      } finally {
        releaseDeliver();
        holding.closeAllConnections();
        await new Promise<void>((resolve) => holding.close(() => { resolve(); }));
      }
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
