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
import { createGameClients, type SurveyData, type WorkLabel } from "../gameClients";
import { startMiningTask } from "../miningTask";
import { startScoutTask } from "../scoutTask";
import { isIdle, ShipTaskRepo, type ShipTask } from "../shipTaskRepo";
import { forceFleetTick, stopBackgroundSchedulers } from "../testSupport/appHooks";
import { bearer, MACHINE_TOKEN } from "../testSupport/authTokens";
import { createTestApp } from "../testSupport/createTestApp";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Recorded, type Stub } from "../testSupport/stubServers";

const SHIP = "MINING-1";
const BASE = "/api/automation/v1/autopilot";
const MARKET = "X1-TEST-MARKET";
const BELT = "X1-TEST-BELT";
const DEST = "X1-TEST-DEST";
const CONTRACT = "cmcontract0000000000000001";
const T0 = new Date("2026-01-01T00:00:00Z");

/** One ship, one contract, one market selling FUEL and IRON_ORE, answering as the three services do. */
class World {
  ship = {
    symbol: SHIP,
    nav: { systemSymbol: "X1-TEST", waypointSymbol: MARKET, status: "DOCKED", route: { arrival: T0.toISOString() } },
    cooldown: { expiration: null },
    fuel: { current: 100, capacity: 100 },
    cargo: { units: 0, capacity: 40, inventory: [] as { symbol: string; units: number }[] },
  };
  contract = {
    id: CONTRACT,
    factionSymbol: "COSMIC",
    type: "PROCUREMENT",
    terms: {
      deadline: "2027-06-01T00:00:00Z",
      payment: { onAccepted: 1000, onFulfilled: 90_000 },
      deliver: [{ tradeSymbol: "IRON_ORE", destinationSymbol: DEST, unitsRequired: 100, unitsFulfilled: 0 }],
    },
    accepted: true,
    fulfilled: false,
    expiration: "2027-07-01T00:00:00Z",
    deadlineToAccept: "2027-02-01T00:00:00Z",
  };
  constructor(private readonly clock: FakeClock) {}

  private hold(units: number): void {
    this.ship.cargo.units = units;
    this.ship.cargo.inventory = units > 0 ? [{ symbol: "IRON_ORE", units }] : [];
  }

  answer = (req: Recorded): { status: number; body: unknown; until?: Promise<void> } => {
    const ok = (body: unknown) => ({ status: 200, body });
    const url = req.url.split("?")[0];
    const sent = (req.body.length > 0 ? JSON.parse(req.body) : {}) as { units?: number; waypointSymbol?: string };
    const nav = this.ship.nav;
    if (nav.status === "IN_TRANSIT" && this.clock.now() >= new Date(nav.route.arrival)) nav.status = "IN_ORBIT";
    if (url === "/copy/ships") return ok([this.ship]);
    if (url === `/copy/ships/${SHIP}`) return ok(this.ship);
    if (url === "/copy/agent") return ok({ credits: 1_000_000 });
    if (url === "/copy/contracts") return ok([this.contract]);
    if (url === "/systems") return ok({ data: [{ symbol: "X1-TEST", charted: true }] });
    if (url === "/systems/X1-TEST/waypoints") {
      return ok({
        data: [
          { symbol: MARKET, type: "PLANET", x: 0, y: 0, traits: [{ symbol: "MARKETPLACE" }] },
          { symbol: BELT, type: "ASTEROID", x: 10, y: 0, traits: [] },
          { symbol: DEST, type: "PLANET", x: 20, y: 0, traits: [] },
        ],
      });
    }
    if (url.startsWith("/waypoints/")) {
      return ok({ symbol: MARKET, exchange: [{ symbol: "FUEL" }], tradeGoods: [{ symbol: "IRON_ORE", sellPrice: 50, purchasePrice: 10 }] });
    }
    switch (url) {
      case `/ships/${SHIP}/orbit`:
        nav.status = "IN_ORBIT";
        return ok({ data: { nav } });
      case `/ships/${SHIP}/dock`:
        nav.status = "DOCKED";
        return ok({ data: { nav } });
      case `/ships/${SHIP}/navigate`: {
        nav.status = "IN_TRANSIT";
        nav.waypointSymbol = sent.waypointSymbol ?? "";
        nav.route = { arrival: new Date(this.clock.now().getTime() + 1000).toISOString() };
        this.ship.fuel.current -= 10;
        return ok({ data: { nav } });
      }
      case `/ships/${SHIP}/refuel`:
        this.ship.fuel.current = this.ship.fuel.capacity;
        return ok({ data: { transaction: { units: 1, totalPrice: 70 } } });
      case `/ships/${SHIP}/survey`: {
        const survey: SurveyData = {
          signature: "S-1",
          symbol: BELT,
          deposits: [{ symbol: "IRON_ORE" }],
          expiration: "2027-01-01T00:00:00Z",
          size: "SMALL",
        };
        return ok({ data: { surveys: [survey], cooldown: { expiration: new Date(this.clock.now().getTime() + 1000).toISOString() } } });
      }
      case `/ships/${SHIP}/extract/survey`:
        this.hold(this.ship.cargo.capacity);
        return ok({
          data: {
            extraction: { yield: { symbol: "IRON_ORE", units: this.ship.cargo.capacity } },
            cooldown: { expiration: new Date(this.clock.now().getTime() + 1000).toISOString() },
          },
        });
      case `/ships/${SHIP}/sell`:
        this.hold(this.ship.cargo.units - (sent.units ?? 0));
        return ok({ data: { transaction: { totalPrice: 2000 } } });
      case `/ships/${SHIP}/purchase`:
        this.hold(this.ship.cargo.units + (sent.units ?? 0));
        return ok({ data: { transaction: { totalPrice: (sent.units ?? 0) * 10 } } });
      case `/contracts/${CONTRACT}/deliver`:
        this.contract.terms.deliver[0].unitsFulfilled += sent.units ?? 0;
        this.hold(this.ship.cargo.units - (sent.units ?? 0));
        return ok({ data: { contract: this.contract } });
      case `/contracts/${CONTRACT}/fulfill`:
        this.contract.fulfilled = true;
        return ok({ agent: { credits: 1_000_000 }, contract: this.contract });
      case `/contracts/${CONTRACT}/accept`:
        this.contract.accepted = true;
        return ok({ agent: { credits: 1_000_000 }, contract: this.contract });
      case "/copy/reconcile":
        return ok({ lastReconciledAt: T0.toISOString() });
      default:
        return { status: 404, body: { error: "not found" } };
    }
  };
}

const labelOf = (call: Recorded) => ({
  kind: call.headers["x-work-kind"],
  cycle: call.headers["x-work-cycle"],
  contract: call.headers["x-work-contract"],
});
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
  /** Resolves when a sale has reached the stub, or the tick is over. */
  const soldOrDone = async (ticking: Promise<unknown>): Promise<void> => {
    const state = { done: false };
    void ticking.finally(() => (state.done = true));
    while (!state.done && sent("sell").length === 0) await new Promise((resolve) => setImmediate(resolve));
  };
  const toIdle = (app: Express) => until(app, async () => isIdle(await row()));

  describe("the clients", () => {
    const clients = () =>
      createGameClients({
        navigationServiceUrl: stub.url,
        agentServiceUrl: stub.url,
        fleetServiceUrl: stub.url,
        authTokenSource: { getToken: () => Promise.resolve(MACHINE_TOKEN) },
      });
    const call = (method: unknown) =>
      (method as (...args: unknown[]) => Promise<unknown>)("a").catch(() => undefined);

    it("labels every action of a labelled client, each of which sends one", async () => {
      const label: WorkLabel = { kind: "contract", cycle: "cycle-1", contract: "C-9" };
      const reads = Object.keys(clients());
      const actions = Object.entries(clients().forWork(label)).filter(([name]) => !reads.includes(name));
      expect(actions.length).toBeGreaterThan(0);
      for (const [name, method] of actions) {
        stub.calls.length = 0;
        await call(method);
        const nonGet = stub.calls.filter((c) => c.method !== "GET");
        expect([name, nonGet.length]).toEqual([name, 1]);
        expect([name, labelOf(nonGet[0])]).toEqual([name, { kind: "contract", cycle: "cycle-1", contract: "C-9" }]);
      }
    });

    it("sends no contract header where there is no contract", async () => {
      await clients().forWork({ kind: "mining", cycle: "cycle-2", contract: null }).refuel(SHIP);
      expect(labelOf(posts()[0])).toEqual({ kind: "mining", cycle: "cycle-2", contract: undefined });
    });

    it("can send nothing but the reconcile without a label", async () => {
      for (const [name, method] of Object.entries(clients())) {
        if (name === "forWork") continue;
        stub.calls.length = 0;
        await call(method);
        for (const c of stub.calls.filter((c) => c.method !== "GET")) {
          expect([name, c.url, labelOf(c)]).toEqual(["reconcileCopy", "/copy/reconcile", { kind: undefined, cycle: undefined, contract: undefined }]);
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
      const id = await tasks().ensureCycle(SHIP);
      expect(await tasks().ensureCycle(SHIP)).toBe(id);
      expect(await row()).toEqual({ ...before, cycleId: id });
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
        await soldOrDone(ticking);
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
});
