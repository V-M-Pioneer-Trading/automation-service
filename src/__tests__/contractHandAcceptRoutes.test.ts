import request from "supertest";
import type { Express } from "express";
import type { Pool } from "pg";
import { ContractRepo } from "../contractRepo";
import { createPool, migrate } from "../db";
import { createTestApp } from "../testSupport/createTestApp";
import { bearer, bearerWithoutScope, machineBearer, TEST_ACTOR } from "../testSupport/authTokens";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Stub } from "../testSupport/stubServers";
import { copyShipBody, isCopyShipRead } from "../testSupport/copyShips";

/**
 * meta#193 over HTTP: auth, the omitted routes, the wire shape, and the whole path from a press to an assignment.
 * One stub stands in for the three upstreams and records every request, so "no game call" is counted by path.
 */
const base = "/api/automation/v1/autopilot";
const SHIP = "MINING-1";

describe("Contracts routes (meta#193)", () => {
  let pool: Pool;
  let upstream: Stub;
  let apps: Express[];
  let copyContracts: unknown[] | "unfilled";
  let credits: number;
  let acceptStatus: number;

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDatabase(pool);
    credits = 1_000_000;
    acceptStatus = 200;
    copyContracts = [];
    upstream = await startStub((req) => {
      const path = req.url.split("?")[0];
      if (req.method === "GET" && path === "/copy/contracts") {
        return copyContracts === "unfilled" ? { status: 503, body: { error: "copy not filled" } } : { status: 200, body: copyContracts };
      }
      if (req.method === "GET" && path === "/copy/agent") return { status: 200, body: { credits } };
      if (req.method === "GET" && path === "/copy") return { status: 200, body: { lastReconciledAt: null, reconciling: false, startedAt: "2026-01-01T00:00:00Z", latestDifferenceId: 0 } };
      if (isCopyShipRead(req.method, path, SHIP)) {
        return {
          status: 200,
          body: copyShipBody(path, { symbol: SHIP, nav: { systemSymbol: "X1", waypointSymbol: "X1-HOME", status: "DOCKED", route: { arrival: "2026-01-01T00:00:00Z" } }, cooldown: { expiration: null }, fuel: { current: 100, capacity: 100 }, cargo: { units: 0, capacity: 10, inventory: [] } }),
        };
      }
      if (req.method === "GET" && path === "/systems") return { status: 200, body: { data: [{ symbol: "X1", charted: true }], total: 1 } }; // meta#198
      if (req.method === "GET" && path === "/systems/X1/waypoints") {
        return {
          status: 200,
          body: { data: [{ symbol: "X1-HOME", type: "PLANET", x: 0, y: 0, traits: [{ symbol: "MARKETPLACE" }] }, { symbol: "X1-BELT", type: "ASTEROID_FIELD", x: 20, y: 0, traits: [] }, { symbol: "X1-MARKET", type: "PLANET", x: 10, y: 0, traits: [{ symbol: "MARKETPLACE" }] }, { symbol: "X1-DEST", type: "PLANET", x: 10, y: 0, traits: [] }] },
        };
      }
      if (req.method === "GET" && path === "/systems/X1/markets") return { status: 200, body: { markets: [] } };
      if (req.method === "POST" && path.endsWith("/accept")) {
        const id = path.split("/")[2];
        if (acceptStatus === 200 && Array.isArray(copyContracts)) {
          const found = (copyContracts as { id: string; accepted: boolean }[]).find((c) => c.id === id);
          if (found !== undefined) found.accepted = true;
        }
        return { status: acceptStatus, body: acceptStatus === 200 ? { agent: { credits }, contract: {} } : { error: { message: "no" } } };
      }
      return { status: 500, body: { error: { message: `unexpected upstream call ${req.method} ${req.url}` } } };
    });
    apps = [];
  });
  afterEach(async () => {
    for (const a of apps) {
      await request(a).post(`${base}/abort`).set("Authorization", bearer());
      await (a.locals.stopBackgroundSchedulers as () => Promise<void>)();
    }
    await upstream.close();
  });

  const clock = new FakeClock(new Date("2026-01-01T00:00:00Z"));
  const app = (withMining = true): Express => {
    const a = createTestApp(
      pool,
      clock,
      withMining
        ? { agentServiceUrl: upstream.url, fleetServiceUrl: upstream.url, navigationServiceUrl: upstream.url, marketServiceUrl: upstream.url, schedulerIntervalMs: 100_000, replanIntervalMs: 300_000 }
        : undefined
    );
    apps.push(a);
    return a;
  };
  const offer = (id: string) => ({
    id,
    factionSymbol: "COSMIC",
    type: "PROCUREMENT",
    terms: { deadline: "2026-06-01T00:00:00Z", payment: { onAccepted: 1_000, onFulfilled: 9_000 }, deliver: [{ tradeSymbol: "IRON_ORE", destinationSymbol: "X1-DEST", unitsRequired: 10, unitsFulfilled: 0 }] },
    accepted: false,
    fulfilled: false,
    expiration: "2026-07-01T00:00:00Z",
    deadlineToAccept: "2026-02-01T00:00:00Z",
  });
  const declined = async (id = "C-1", expectedProfit = -200): Promise<void> => {
    await new ContractRepo(pool, clock).record({
      contractId: id, tradeSymbol: "IRON_ORE", destinationWaypoint: "X1-DEST", unitsRequired: 10, totalPayment: 10_000, status: "declined",
      expectedProfit, cycleHours: 1, travelDistance: 10, procurementMarket: "X1-MARKET", operatorAccepted: false,
    });
    (copyContracts as unknown[]).push(offer(id));
  };
  const post = (a: Express, id = "C-1", auth = bearer()) => request(a).post(`${base}/contracts/${id}/accept`).set("Authorization", auth).send({});
  const get = (a: Express, auth = bearer()) => request(a).get(`${base}/contracts`).set("Authorization", auth);
  const calls = (needle: string) => upstream.calls.filter((c) => c.url.includes(needle)).length;

  describe("auth and registration", () => {
    it.each([
      ["no token", () => undefined],
      ["a token without fleet:control", () => bearerWithoutScope()],
      ["the machine token", () => machineBearer()],
    ])("refuses the press for %s, and calls nothing upstream", async (_name, auth) => {
      await declined();
      const a = app();
      const pressing = request(a).post(`${base}/contracts/C-1/accept`).send({});
      const header = auth();
      if (header !== undefined) void pressing.set("Authorization", header);
      expect([401, 403]).toContain((await pressing).status);
      expect(upstream.calls).toEqual([]);
    });

    // meta#199: the decisions read is public. It reads stores with this service's own machine token, so a visitor
    // (no header, or a header it never reads) makes exactly the calls an operator does and gets the same body.
    it("answers the list to a visitor as it answers an operator: the same body, the same store reads, nothing else", async () => {
      await declined();
      const a = app();
      const operator = await get(a);
      expect(operator.status).toBe(200);
      const seen = () => upstream.calls.map((c) => `${c.method} ${c.url}`).sort();
      const operatorCalls = seen();
      expect(operatorCalls).toEqual(["GET /copy/agent", "GET /copy/contracts", "GET /copy/ships"]);

      for (const header of [undefined, "Bearer test-token-inactive", machineBearer(), bearerWithoutScope()]) {
        upstream.calls.length = 0;
        const req = request(a).get(`${base}/contracts`);
        const res = header === undefined ? await req : await req.set("Authorization", header);
        expect(res.status).toBe(200);
        expect(res.body).toEqual(operator.body);
        expect(seen()).toEqual(operatorCalls);
      }
    });

    it("refuses a press by a caller holding fleet:control that is not an operator: 403, no call", async () => {
      await declined();
      const res = await post(app(), "C-1", bearer({ sub: "mch_x", kind: "machine", scopes: ["fleet:control"] }));
      expect(res.status).toBe(403);
      expect(upstream.calls).toEqual([]);
      expect((await new ContractRepo(pool, clock).get("C-1"))?.status).toBe("declined");
    });

    it("registers neither route without a fleet scheduler", async () => {
      const a = app(false);
      expect((await get(a)).status).toBe(404);
      expect((await post(a)).status).toBe(404);
    });
  });

  describe("the list", () => {
    it("answers the rows, with only stored reads upstream", async () => {
      await declined();
      const res = await get(app());
      expect(res.status).toBe(200);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect((res.body as { contracts: unknown[] }).contracts).toEqual([
        expect.objectContaining({ contractId: "C-1", status: "declined", payment: 10_000, expectedCost: 10_200, expectedProfit: -200, reason: "below-threshold", acceptable: true }),
      ]);
      expect(upstream.calls.map((c) => `${c.method} ${c.url}`).sort()).toEqual(["GET /copy/agent", "GET /copy/contracts", "GET /copy/ships"]);
    });

    it("answers 503 while the stored copy does not exist, and never calls the game", async () => {
      await declined();
      copyContracts = "unfilled";
      const res = await get(app());
      expect(res.status).toBe(503);
      expect(upstream.calls.some((c) => c.method === "POST")).toBe(false);
    });
  });

  describe("the press", () => {
    it("accepts once; a double click is one game call and one event; both answers are 200", async () => {
      await declined();
      const a = app();
      const [one, two] = await Promise.all([post(a), post(a)]);
      expect([one.status, two.status]).toEqual([200, 200]);
      expect(calls("/accept")).toBe(1);
      const events = ((await request(a).get(`${base}/events`)).body as { events: { type: string; detail: Record<string, unknown> }[] }).events.filter((e) => e.type === "contract_accepted");
      expect(events).toHaveLength(1);
      expect(events[0].detail).toMatchObject({ by: "operator", actor: TEST_ACTOR, previousStatus: "declined", gameCall: true });
      expect(await post(a)).toMatchObject({ status: 200, body: { status: "accepted", gameCall: false } });
      expect(calls("/accept")).toBe(1);
    });

    it("works while the autopilot is disarmed (an operator action, not a spend of the autopilot)", async () => {
      await declined();
      expect((await post(app())).status).toBe(200);
    });

    it("404 for an unknown contract", async () => {
      expect((await post(app(), "C-NONE")).status).toBe(404);
    });

    it("a game refusal answers 409 refused, and a repeat press answers 409 outcome-pending with no second call", async () => {
      await declined();
      acceptStatus = 400;
      const a = app();
      expect(await post(a)).toMatchObject({ status: 409, body: { error: { message: "refused" } } });
      expect(await post(a)).toMatchObject({ status: 409, body: { error: { message: "outcome-pending" } } });
      expect(calls("/accept")).toBe(1);
    });

    it("an upstream that does not answer is 502 outcome-unknown, and a repeat press does not call again", async () => {
      await declined();
      acceptStatus = 503;
      const a = app();
      expect(await post(a)).toMatchObject({ status: 502, body: { error: { message: "outcome-unknown" } } });
      expect(await post(a)).toMatchObject({ status: 409, body: { error: { message: "outcome-pending" } } });
      expect(calls("/accept")).toBe(1);
    });
  });

  describe("press, then the scheduler (A2, A3)", () => {
    const arm = (a: Express) => request(a).post(`${base}/arm`).set("Authorization", bearer()).send({ mode: "live" });
    const tick = (a: Express) => (a.locals.forceFleetTick as () => Promise<void>)();
    const task = async () => (await request(app_ ?? apps[0]).get(`${base}/ships/${SHIP}`)).body as { task: { contractId: string | null; taskKind: string | null } };
    let app_: Express | undefined;

    beforeEach(() => {
      app_ = undefined;
    });

    it("assigns the hand-accepted contract at its next assignment although its profit is negative and mining is viable", async () => {
      await declined();
      app_ = app();
      expect((await post(app_)).status).toBe(200);
      await arm(app_);
      await tick(app_);
      expect((await task()).task).toMatchObject({ contractId: "C-1", taskKind: "contract" });
      expect((await new ContractRepo(pool, clock).get("C-1"))?.status).toBe("assigned");
      expect(calls("/accept")).toBe(1);
    });

    it("an unpressed declined contract is not assigned: the same world, mining instead", async () => {
      await declined();
      app_ = app();
      await arm(app_);
      await tick(app_);
      expect((await task()).task).toMatchObject({ contractId: null, taskKind: "mining" });
      expect(calls("/accept")).toBe(0);
    });

    it("at the reserve floor it waits: the list says reserve-floor, the tick assigns it nothing and nothing is bought", async () => {
      await declined();
      app_ = app();
      expect((await post(app_)).status).toBe(200);
      credits = 10_000;
      await arm(app_);
      const listed = (await get(app_)).body as { contracts: { contractId: string; waiting: string | null }[] };
      expect(listed.contracts.find((c) => c.contractId === "C-1")?.waiting).toBe("reserve-floor");
      await tick(app_);
      expect((await task()).task.contractId).toBeNull();
      expect(calls("/purchase")).toBe(0);
      expect((await new ContractRepo(pool, clock).get("C-1"))?.status).toBe("accepted");
    });
  });
});
