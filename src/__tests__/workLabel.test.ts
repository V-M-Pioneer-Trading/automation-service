/**
 * @file meta#476: every action that can move credits carries the work label of the ship's cycle. The real game clients
 * run against one recording HTTP stub that plays agent-, fleet- and navigation-service, over real Postgres.
 */

import type { Express } from "express";
import type { Pool } from "pg";
import request from "supertest";
import { ContractRepo } from "../contractRepo";
import { startContractTask } from "../contractTask";
import { createPool, migrate } from "../db";
import { createGameClients, type WorkLabel } from "../gameClients";
import { startMiningTask } from "../miningTask";
import { startScoutTask } from "../scoutTask";
import { labelOf as workLabelOf } from "../workLabel";
import { isIdle, ShipTaskRepo, type ShipTask } from "../shipTaskRepo";
import { forceFleetTick, stopBackgroundSchedulers } from "../testSupport/appHooks";
import { bearer, MACHINE_TOKEN } from "../testSupport/authTokens";
import { createTestApp } from "../testSupport/createTestApp";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Recorded, type Stub } from "../testSupport/stubServers";
import { BELT, CONTRACT, DEST, MARKET, SHIP, T0, World } from "../testSupport/world";

const BASE = "/api/automation/v1/autopilot";
const CYCLES = "/earnings/cycles";

const labelOf = (call: Recorded) => ({
  kind: call.headers["x-work-kind"],
  cycle: call.headers["x-work-cycle"],
  contract: call.headers["x-work-contract"],
});
const routeOf = (call: Recorded) => ({
  from: call.headers["x-work-from"],
  to: call.headers["x-work-to"],
  good: call.headers["x-work-good"],
});
const MINING = { from: BELT, to: MARKET, good: undefined };
const TRIP = { from: MARKET, to: DEST, good: "IRON_ORE" };
const NONE = { from: undefined, to: undefined, good: undefined };
/** `POST /ships/MINING-1/sell` is "sell", `POST /contracts/<id>/fulfill` is "fulfill". */
const actionOf = (call: Recorded): string => call.url.replace(/^\/(ships|contracts)\/[^/]+\//, "").replace("/survey", "");

describe("the work label (meta#476)", () => {
  let pool: Pool;
  let clock: FakeClock;
  let world: World;
  let stub: Stub;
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
    clock = new FakeClock(T0);
    world = new World(clock);
    stub = await startStub((req) => world.answer(req));
    apps = [];
  });
  afterEach(async () => {
    for (const a of apps) {
      await request(a).post(`${BASE}/abort`).set("Authorization", bearer());
      await stopBackgroundSchedulers(a);
    }
    await stub.close();
  });

  const startApp = async (): Promise<Express> => {
    const app = createTestApp(pool, clock, {
      agentServiceUrl: stub.url,
      fleetServiceUrl: stub.url,
      navigationServiceUrl: stub.url,
      marketServiceUrl: stub.url,
      schedulerIntervalMs: 100_000,
      replanIntervalMs: 100_000_000,
    });
    apps.push(app);
    await request(app).post(`${BASE}/arm`).set("Authorization", bearer()).send({ mode: "live" });
    return app;
  };

  const tasks = () => new ShipTaskRepo(pool, clock);
  const row = async (): Promise<ShipTask> => {
    const task = await tasks().get(SHIP);
    if (task === null) throw new Error("no row");
    return task;
  };
  const seedMining = async () => {
    await tasks().save(startMiningTask(await tasks().getOrCreate(SHIP), BELT));
  };
  const seedContract = async (fields: Partial<ShipTask> = {}) => {
    const contracts = new ContractRepo(pool, clock);
    await contracts.record({
      contractId: CONTRACT,
      tradeSymbol: "IRON_ORE",
      destinationWaypoint: DEST,
      unitsRequired: 100,
      totalPayment: 91_000,
      status: "accepted",
      expectedProfit: 80_000,
      cycleHours: 1,
      travelDistance: 40,
      procurementMarket: MARKET,
      operatorAccepted: false,
    });
    const claimed = await contracts.claim(CONTRACT);
    if (claimed === null) throw new Error("not claimed");
    await tasks().save({ ...startContractTask(await tasks().getOrCreate(SHIP), claimed), ...fields });
  };

  const tick = async (app: Express) => {
    await forceFleetTick(app);
    clock.advance(5000);
  };
  const posts = () => stub.calls.filter((c) => c.method === "POST");
  const sent = (action: string) => posts().filter((c) => actionOf(c) === action);
  /** Ticks until `done`, at most 200 times. */
  const until = async (app: Express, done: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 200; i++) {
      if (await done()) return;
      await tick(app);
    }
    throw new Error("never done");
  };
  /** Resolves when `action` has reached the stub, or the tick is over. */
  const reachedOrDone = async (action: string, ticking: Promise<unknown>): Promise<void> => {
    const state = { done: false };
    void ticking.finally(() => (state.done = true));
    while (!state.done && sent(action).length === 0) await new Promise((resolve) => setImmediate(resolve));
  };
  const toIdle = (app: Express) => until(app, async () => isIdle(await row()));

  describe("the clients", () => {
    const clients = () =>
      createGameClients({
        navigationServiceUrl: stub.url,
        marketServiceUrl: stub.url,
        agentServiceUrl: stub.url,
        fleetServiceUrl: stub.url,
        authTokenSource: { getToken: () => Promise.resolve(MACHINE_TOKEN) },
      });
    const call = (method: unknown) =>
      (method as (...args: unknown[]) => Promise<unknown>)("a").catch(() => undefined);

    it("labels every action of a labelled client, each of which sends one", async () => {
      const label: WorkLabel = { kind: "contract", cycle: "cycle-1", contract: "C-9", from: "X1-A", to: "X1-B", good: "FUEL" };
      const reads = Object.keys(clients());
      const actions = Object.entries(clients().forWork(label)).filter(([name]) => !reads.includes(name));
      expect(actions.length).toBeGreaterThan(0);
      for (const [name, method] of actions) {
        stub.calls.length = 0;
        await call(method);
        const nonGet = stub.calls.filter((c) => c.method !== "GET");
        expect([name, nonGet.length]).toEqual([name, 1]);
        expect([name, labelOf(nonGet[0])]).toEqual([name, { kind: "contract", cycle: "cycle-1", contract: "C-9" }]);
        expect([name, routeOf(nonGet[0])]).toEqual([name, { from: "X1-A", to: "X1-B", good: "FUEL" }]);
      }
    });

    it("sends no contract header where there is no contract", async () => {
      await clients().forWork({ kind: "mining", cycle: "cycle-2", contract: null, from: null, to: null, good: null }).refuel(SHIP);
      expect(labelOf(posts()[0])).toEqual({ kind: "mining", cycle: "cycle-2", contract: undefined });
      expect(routeOf(posts()[0])).toEqual(NONE);
    });

    it("can send nothing but the reconcile and the site's refresh without a label", async () => {
      const unlabelled: Record<string, string> = { reconcileCopy: "/copy/reconcile", refreshConstructionSite: "/waypoints/a/construction/refresh" };
      for (const [name, method] of Object.entries(clients())) {
        if (name === "forWork") continue;
        stub.calls.length = 0;
        await call(method);
        for (const c of stub.calls.filter((c) => c.method !== "GET")) {
          expect([name, c.url, labelOf(c)]).toEqual([name, unlabelled[name], { kind: undefined, cycle: undefined, contract: undefined }]);
          expect([name, routeOf(c)]).toEqual([name, NONE]);
        }
      }
    });
  });

  describe("a mining cycle", () => {
    it("carries one identity on every action, and the next cycle another", async () => {
      const app = await startApp();
      await seedMining();
      await toIdle(app);
      const first = posts().map(labelOf);
      expect(sent("sell")).toHaveLength(1);
      expect(sent("refuel").length).toBeGreaterThan(0);
      expect(new Set(first.map((l) => l.kind))).toEqual(new Set(["mining"]));
      expect(new Set(first.map((l) => l.cycle)).size).toBe(1);
      expect(first[0].cycle).toEqual(expect.stringMatching(/^[\x20-\x7e]{1,64}$/));
      expect((await row()).cycleId).toBeNull();

      stub.calls.length = 0;
      await seedMining();
      await toIdle(app);
      expect(new Set(posts().map((c) => labelOf(c).cycle)).size).toBe(1);
      expect(labelOf(posts()[0]).cycle).not.toBe(first[0].cycle);
    });

    it("keeps its identity over a restart between two actions", async () => {
      const app = await startApp();
      await seedMining();
      await until(app, () => sent("extract").length === 1);
      const before = labelOf(sent("extract")[0]).cycle;
      await request(app).post(`${BASE}/abort`).set("Authorization", bearer());
      await stopBackgroundSchedulers(app);

      await toIdle(await startApp());
      expect(before).toBeDefined();
      expect(labelOf(sent("sell")[0]).cycle).toBe(before);
      expect(new Set(posts().map((c) => labelOf(c).cycle))).toEqual(new Set([before]));
    });
  });

  describe("scout work", () => {
    it("labels its refuel as scout", async () => {
      const app = await startApp();
      world.ship.fuel.current = 5;
      await tasks().save(startScoutTask(await tasks().getOrCreate(SHIP), DEST));
      await until(app, () => sent("refuel").length === 1);
      expect(labelOf(sent("refuel")[0])).toEqual({ kind: "scout", cycle: (await row()).cycleId, contract: undefined });
    });
  });

  describe("a contract of 100 with a hold of 40", () => {
    it("is three trips with three identities, the fulfil on the third", async () => {
      const app = await startApp();
      await seedContract();
      await toIdle(app);
      const purchases = sent("purchase").map(labelOf);
      expect(purchases).toHaveLength(3);
      expect(new Set(purchases.map((l) => l.cycle)).size).toBe(3);
      for (const l of [...purchases, ...sent("fulfill").map(labelOf)]) {
        expect(l).toMatchObject({ kind: "contract", contract: CONTRACT });
      }
      expect(labelOf(sent("fulfill")[0]).cycle).toBe(purchases[2].cycle);
      expect(sent("deliver").map((c) => labelOf(c).cycle)).toEqual(purchases.map((l) => l.cycle));
      expect(sent("refuel").length).toBeGreaterThan(0);
      for (const refuel of sent("refuel")) {
        expect(labelOf(refuel)).toMatchObject({ kind: "contract", contract: CONTRACT });
        expect(purchases.map((l) => l.cycle)).toContain(labelOf(refuel).cycle);
      }
    });

    it("starts a new identity after a skipped delivery", async () => {
      const app = await startApp();
      await seedContract();
      await until(app, () => sent("purchase").length === 1);
      world.ship.cargo = { units: 0, capacity: 40, inventory: [] }; // sold by hand before the delivery
      // The stored copy moves on: a reconcile settles after the call (meta#606).
      clock.advance(200_000);
      world.reconcile();
      await until(app, () => sent("purchase").length === 2);
      const [first, second] = sent("purchase").map((c) => labelOf(c).cycle);
      expect(second).not.toBe(first);
    });

    it.each(["partly delivered", "delivered"])("keeps the identity when a delivery was %s by hand", async (how) => {
      const app = await startApp();
      await seedContract();
      await until(app, () => sent("purchase").length === 1);
      await until(app, async () => (await row()).phase === "CONTRACT_DELIVER");
      const before = (await row()).cycleId;
      world.contract.terms.deliver[0].unitsFulfilled = how === "delivered" ? 100 : 10;
      const handWork = sent("deliver").length;
      world.answer = ((answer) => (req: Recorded) =>
        req.url.endsWith("/deliver") ? { status: 400, body: { error: { message: "no" } } } : answer(req))(world.answer);
      await until(app, () => sent("deliver").length > handWork);
      expect(before).not.toBeNull();
      expect((await row()).cycleId).toBe(before);
    });
  });

  describe("accepting", () => {
    const accepted = { kind: "contract", cycle: `accept-${CONTRACT}`, contract: CONTRACT };

    it("labels the accept of discovery", async () => {
      world.contract.accepted = false;
      const app = await startApp();
      await until(app, () => sent("accept").length === 1);
      expect(labelOf(sent("accept")[0])).toEqual(accepted);
      expect(routeOf(sent("accept")[0])).toEqual(TRIP);
    });

    it("labels the operator's press on an offer", async () => {
      world.contract.accepted = false;
      const app = await startApp();
      await request(app).post(`${BASE}/abort`).set("Authorization", bearer());
      await new ContractRepo(pool, clock).record({
        contractId: CONTRACT,
        tradeSymbol: "IRON_ORE",
        destinationWaypoint: DEST,
        unitsRequired: 100,
        totalPayment: 91_000,
        status: "declined",
        expectedProfit: 0,
        cycleHours: 1,
        travelDistance: 40,
        procurementMarket: MARKET,
        operatorAccepted: false,
      });
      const res = await request(app).post(`${BASE}/contracts/${CONTRACT}/accept`).set("Authorization", bearer()).send({});
      expect(res.status).toBe(200);
      expect(labelOf(sent("accept")[0])).toEqual(accepted);
      expect(routeOf(sent("accept")[0])).toEqual(TRIP);
    });
  });

  describe("the identity of a task", () => {
    it("is made for a row that has none, before the next send, and kept", async () => {
      const app = await startApp();
      await seedMining();
      await tasks().save({ ...(await row()), phase: "SELL", marketWaypoint: MARKET, tradeSymbol: "IRON_ORE" });
      world.ship.cargo = { units: 40, capacity: 40, inventory: [{ symbol: "IRON_ORE", units: 40 }] };
      expect((await row()).cycleId).toBeNull();
      await until(app, () => sent("sell").length === 1);
      expect(labelOf(sent("sell")[0]).cycle).toBe((await row()).cycleId);
    });

    it("is made without touching updated_at, and never replaced", async () => {
      await seedMining();
      const before = await row();
      clock.advance(60_000);
      const made = await tasks().ensureCycle(SHIP);
      expect(made.cycleBeganAt).toEqual(clock.now());
      clock.advance(60_000);
      expect(await tasks().ensureCycle(SHIP)).toEqual(made);
      expect(await row()).toEqual({ ...before, ...made });
    });

    it("survives an abort while a sale is held, and is used again once armed", async () => {
      const app = await startApp();
      await seedMining();
      await tasks().save({ ...(await row()), phase: "SELL", marketWaypoint: MARKET, tradeSymbol: "IRON_ORE" });
      world.ship.cargo = { units: 40, capacity: 40, inventory: [{ symbol: "IRON_ORE", units: 40 }] };
      const answer = world.answer;
      let release = (): void => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let holding = true;
      world.answer = (req) => {
        if (!req.url.endsWith("/sell") || !holding) return answer(req);
        holding = false;
        return { ...answer(req), until: gate };
      };
      let ticking = Promise.resolve();
      for (let i = 0; i < 20 && sent("sell").length === 0; i++) {
        ticking = tick(app);
        await reachedOrDone("sell", ticking);
      }
      expect(sent("sell")).toHaveLength(1);

      const aborting = request(app).post(`${BASE}/abort`).set("Authorization", bearer()).then((r) => r);
      for (let i = 0; i < 200; i++) {
        const status = await request(app).get(`${BASE}/status`);
        if ((status.body as { status: string }).status === "aborted") break;
      }
      release();
      expect((await aborting).status).toBe(200);
      await ticking;
      // Discarded, and the trade volume left some aboard: the same run goes on.
      expect(await row()).toMatchObject({ phase: "SELL", cycleId: labelOf(sent("sell")[0]).cycle });
      world.ship.cargo = { units: 20, capacity: 40, inventory: [{ symbol: "IRON_ORE", units: 20 }] };
      // The stored copy moves on: a reconcile settles after the call (meta#606).
      clock.advance(200_000);
      world.reconcile();

      await request(app).post(`${BASE}/arm`).set("Authorization", bearer()).send({ mode: "live" });
      await until(app, () => sent("sell").length === 2);
      const [first, second] = sent("sell").map((c) => labelOf(c).cycle);
      expect(first).toBeDefined();
      expect(second).toBe(first);
    });

    it.each(["pause", "abort"])("sends nothing when a %s lands while it is made", async (verb) => {
      const app = await startApp();
      await seedMining();
      // eslint-disable-next-line @typescript-eslint/unbound-method -- called with `this` below
      const real = ShipTaskRepo.prototype.ensureCycle;
      const spy = jest.spyOn(ShipTaskRepo.prototype, "ensureCycle").mockImplementation(async function (this: ShipTaskRepo, ship) {
        const id = await real.call(this, ship);
        const res = request(app).post(`${BASE}/${verb}`).set("Authorization", bearer()).send({});
        void res.then(() => undefined);
        for (let i = 0; i < 1000; i++) {
          const status = (await request(app).get(`${BASE}/status`)).body as { status: string };
          if (status.status !== "armed") break;
        }
        return id;
      });
      await tick(app);
      spy.mockRestore();
      expect(posts()).toEqual([]);
    });

    it("sends nothing and counts no failure against the target when it cannot be written", async () => {
      const app = await startApp();
      await seedMining();
      const spy = jest.spyOn(ShipTaskRepo.prototype, "ensureCycle").mockRejectedValue(new Error("db down"));
      await tick(app);
      spy.mockRestore();
      expect(posts()).toEqual([]);
      expect(await row()).toMatchObject({ failureCount: 0, unrelatedFailureCount: 0 });
    });
  });

  describe("the route of the work (meta#492)", () => {
    it("is the field and the market of a mining cycle, the market left out until it is chosen", async () => {
      const app = await startApp();
      await seedMining();
      await toIdle(app);
      expect(routeOf(posts()[0])).toEqual({ ...MINING, to: undefined });
      expect(routeOf(sent("sell")[0])).toEqual(MINING);
      expect(routeOf(sent("refuel")[sent("refuel").length - 1])).toEqual(MINING);
    });

    it("is the market, the destination and the good on every action of a contract", async () => {
      const app = await startApp();
      await seedContract();
      await toIdle(app);
      expect(sent("fulfill")).toHaveLength(1);
      for (const call of posts().filter((c) => c.url !== CYCLES)) expect([call.url, routeOf(call)]).toEqual([call.url, TRIP]);
    });

    it("is the system alone for a scout", async () => {
      const app = await startApp();
      world.ship.fuel.current = 5;
      await tasks().save(startScoutTask(await tasks().getOrCreate(SHIP), DEST));
      await until(app, () => sent("refuel").length === 1);
      expect(routeOf(sent("refuel")[0])).toEqual({ from: "X1-TEST", to: undefined, good: undefined });
    });

    it("trims a part, and leaves out one that agent-service would refuse", () => {
      const task = { taskKind: "contract", cycleId: "c", contractId: "C-9" } as ShipTask & { cycleId: string };
      expect(workLabelOf({ ...task, marketWaypoint: "  X1-A  ", destinationWaypoint: "   ", tradeSymbol: "IRON\u00d6RE" })).toMatchObject({
        from: "X1-A",
        to: null,
        good: null,
      });
      expect(workLabelOf({ ...task, marketWaypoint: "x".repeat(65), destinationWaypoint: "x".repeat(64), tradeSymbol: null })).toMatchObject({
        from: null,
        to: "x".repeat(64),
        good: null,
      });
    });
  });

  describe("finished cycles (meta#492)", () => {
    const reports = () => posts().filter((c) => c.url === CYCLES);
    const startedAt = (call: Recorded) => (JSON.parse(call.body) as { startedAt: string }).startedAt;
    const began = async () => (await row()).cycleBeganAt?.toISOString();
    const delivered = (app: Express, times: number) => until(app, () => sent("deliver").length === times);
    let logged: jest.SpyInstance;
    beforeEach(() => {
      logged = jest.spyOn(console, "error").mockImplementation(() => undefined);
    });
    afterEach(() => {
      logged.mockRestore();
    });
    const reportErrors = () => (logged.mock.calls as unknown[][]).filter((c) => String(c[0]).includes("cycle_report_error"));

    it("reports a mining cycle once, with its label, route and start", async () => {
      const app = await startApp();
      await seedMining();
      await tick(app);
      const start = await began();
      await toIdle(app);
      expect(reports()).toHaveLength(1);
      expect(start).toBeDefined();
      expect(startedAt(reports()[0])).toBe(start);
      expect(labelOf(reports()[0])).toEqual(labelOf(sent("sell")[0]));
      expect(routeOf(reports()[0])).toEqual(MINING);
      expect((await row()).cycleBeganAt).toBeNull();
      await tick(app);
      expect(reports()).toHaveLength(1);
    });

    it("keeps the start over a restart", async () => {
      const app = await startApp();
      await seedMining();
      await until(app, () => sent("extract").length === 1);
      const start = await began();
      await request(app).post(`${BASE}/abort`).set("Authorization", bearer());
      await stopBackgroundSchedulers(app);
      clock.advance(600_000);
      await toIdle(await startApp());
      expect(reports().map(startedAt)).toEqual([start]);
    });

    it("reports every trip of a contract with its own start, the last one at its delivery", async () => {
      const app = await startApp();
      await seedContract();
      await delivered(app, 3);
      expect(reports()).toHaveLength(3);
      expect(sent("fulfill")).toHaveLength(0);
      await toIdle(app);
      expect(sent("fulfill")).toHaveLength(1);
      expect(reports()).toHaveLength(3);
      expect(reports().map((c) => labelOf(c).cycle)).toEqual(sent("deliver").map((c) => labelOf(c).cycle));
      expect(reports().map(routeOf)).toEqual([TRIP, TRIP, TRIP]);
      const starts = reports().map((c) => Date.parse(startedAt(c)));
      expect(starts[1]).toBeGreaterThan(starts[0]);
      expect(starts[2]).toBeGreaterThan(starts[1]);
    });

    it("has reported the last trip when the contract is then fulfilled by hand", async () => {
      const app = await startApp();
      await seedContract();
      await delivered(app, 3);
      world.contract.fulfilled = true;
      for (let i = 0; i < 5; i++) await tick(app);
      expect(reports()).toHaveLength(3);
    });

    it("reports one trip when the rest is delivered by hand", async () => {
      const app = await startApp();
      await seedContract();
      await delivered(app, 1);
      world.contract.terms.deliver[0].unitsFulfilled = 100;
      await toIdle(app);
      expect(reports()).toHaveLength(1);
    });

    it("reports a scout when its routine ends", async () => {
      const app = await startApp();
      await tasks().save(startScoutTask(await tasks().getOrCreate(SHIP), DEST));
      await toIdle(app);
      expect(reports().map(labelOf)).toEqual([{ kind: "scout", cycle: expect.any(String) as string, contract: undefined }]);
      expect(routeOf(reports()[0])).toEqual({ from: "X1-TEST", to: undefined, good: undefined });
    });

    it("reports a confirmed Shadow cycle", async () => {
      world.fieldType = "ASTEROID_FIELD";
      const app = await startApp();
      await request(app).post(`${BASE}/abort`).set("Authorization", bearer());
      await request(app).post(`${BASE}/arm`).set("Authorization", bearer()).send({ mode: "shadow" });
      await seedMining();
      const stamp = (await request(app).get("/api/automation/v1/planner/evaluation").query({ ships: SHIP })).body as {
        evaluations: { stamp: number }[];
      };
      const res = await request(app)
        .post(`${BASE}/ships/${SHIP}/cycle`)
        .set("Authorization", bearer())
        .send({ kind: "mining", target: BELT, proposal: false, stamp: stamp.evaluations[0].stamp });
      expect(res.status).toBe(200);
      await toIdle(app);
      expect(sent("sell")).toHaveLength(1);
      expect(routeOf(sent("sell")[0])).toEqual(MINING);
      expect(reports()).toHaveLength(1);
      expect(labelOf(reports()[0])).toEqual(labelOf(sent("sell")[0]));
    });

    it("reports nothing for a hold that was emptied by hand", async () => {
      const app = await startApp();
      await seedMining();
      await until(app, () => sent("extract").length === 1);
      world.load(world.ship, 0);
      await tasks().save({ ...(await row()), phase: "SELL", marketWaypoint: MARKET, tradeSymbol: "IRON_ORE" });
      await toIdle(app);
      expect(sent("sell")).toHaveLength(0);
      expect(reports()).toEqual([]);
    });

    it("reports nothing for a skipped delivery", async () => {
      const app = await startApp();
      await seedContract();
      await until(app, () => sent("purchase").length === 1);
      world.load(world.ship, 0);
      // The stored copy moves on: a reconcile settles after the call (meta#606).
      clock.advance(200_000);
      world.reconcile();
      await until(app, () => sent("purchase").length === 2);
      expect(reports()).toEqual([]);
    });

    it("reports nothing for a task the operator takes", async () => {
      const app = await startApp();
      await seedMining();
      await until(app, () => sent("extract").length === 1);
      await request(app).post(`${BASE}/ships/${SHIP}/manual`).set("Authorization", bearer());
      for (let i = 0; i < 5; i++) await tick(app);
      expect(isIdle(await row())).toBe(true);
      expect((await row()).cycleBeganAt).toBeNull();
      expect(reports()).toEqual([]);
    });

    it("reports nothing for a delivery whose result is discarded", async () => {
      const app = await startApp();
      await seedContract();
      await until(app, async () => (await row()).phase === "CONTRACT_DELIVER");
      const release = world.hold("deliver");
      let ticking = Promise.resolve();
      for (let i = 0; i < 20 && sent("deliver").length === 0; i++) {
        ticking = tick(app);
        await reachedOrDone("deliver", ticking);
      }
      const aborting = request(app).post(`${BASE}/abort`).set("Authorization", bearer()).then((r) => r);
      for (let i = 0; i < 200; i++) {
        const status = await request(app).get(`${BASE}/status`);
        if ((status.body as { status: string }).status === "aborted") break;
      }
      release();
      await aborting;
      await ticking;
      expect(reports()).toEqual([]);
    });

    it("reports nothing for a cycle that was running at the deploy", async () => {
      const app = await startApp();
      await seedMining();
      await until(app, () => sent("extract").length === 1);
      await pool.query("UPDATE ship_task SET cycle_began_at = NULL");
      await toIdle(app);
      expect(reports()).toEqual([]);
    });

    it.each([500, 404, "never"] as const)("saves the step once and sends nothing again when the report answers %s", async (how) => {
      const app = await startApp();
      await seedContract();
      const answer = world.answer;
      let release = (): void => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      world.answer = (req) => {
        if (req.url !== CYCLES) return answer(req);
        return how === "never" ? { status: 204, body: {}, until: gate } : { status: how, body: { error: "no" } };
      };
      try {
        await delivered(app, 1);
        expect(await row()).toMatchObject({ phase: "CONTRACT_TRAVEL_TO_MARKET", unitsDelivered: 40, cycleId: null, failureCount: 0 });
        expect(reportErrors()).toHaveLength(1);
        await until(app, () => sent("purchase").length === 2);
        expect(reports()).toHaveLength(1);
        expect(sent("deliver")).toHaveLength(1);
      } finally {
        release();
      }
    }, 15_000);
  });

  describe("abandoned and press-continued cycles (meta#492)", () => {
    const reports = () => posts().filter((c) => c.url === CYCLES);
    const startedAt = (call: Recorded) => (JSON.parse(call.body) as { startedAt: string }).startedAt;
    const shadow = async (app: Express) => {
      await request(app).post(`${BASE}/abort`).set("Authorization", bearer());
      await request(app).post(`${BASE}/arm`).set("Authorization", bearer()).send({ mode: "shadow" });
    };
    const press = async (app: Express, kind: string, target: string) => {
      const ev = (await request(app).get("/api/automation/v1/planner/evaluation").query({ ships: SHIP })).body as {
        evaluations: { stamp: number }[];
      };
      const res = await request(app)
        .post(`${BASE}/ships/${SHIP}/cycle`)
        .set("Authorization", bearer())
        .send({ kind, target, proposal: false, stamp: ev.evaluations[0].stamp });
      expect(res.status).toBe(200);
    };

    it("reports nothing for an abandoned cycle", async () => {
      const app = await startApp();
      await seedMining();
      await until(app, async () => {
        world.refused.set("extract", 400);
        return isIdle(await row());
      });
      expect(reports()).toEqual([]);
      expect((await row()).cycleBeganAt).toBeNull();
    });

    it("reports one trip when the rest is delivered by hand and a press continues", async () => {
      const app = await startApp();
      await seedContract();
      await until(app, () => sent("deliver").length === 1);
      await shadow(app);
      world.contract.terms.deliver[0].unitsFulfilled = 100;
      await press(app, "contract", CONTRACT);
      await toIdle(app);
      expect(sent("fulfill")).toHaveLength(1);
      expect(reports()).toHaveLength(1);
    });

    it("keeps the start of a cycle a press continues", async () => {
      world.fieldType = "ASTEROID_FIELD";
      const app = await startApp();
      await seedMining();
      await until(app, () => sent("extract").length === 1);
      const start = (await row()).cycleBeganAt?.toISOString();
      await shadow(app);
      clock.advance(3_600_000);
      await press(app, "mining", BELT);
      expect((await row()).cycleBeganAt?.toISOString()).toBe(start);
      await toIdle(app);
      expect(reports().map(startedAt)).toEqual([start]);
    });

    it("reports nothing for a contract given back before the purchase (meta#490)", async () => {
      // 20 to the delivery point: 40 in BURN, on a tank of 30.
      world.ship.nav.flightMode = "BURN";
      world.ship.fuel = { current: 30, capacity: 30 };
      const app = await startApp();
      await seedContract();
      await until(app, async () => isIdle(await row()));
      expect(sent("purchase")).toEqual([]);
      expect(reports()).toEqual([]);
      expect((await row()).cycleBeganAt).toBeNull();
    });
  });
});
