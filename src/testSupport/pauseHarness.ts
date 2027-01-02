/**
 * @file What the pause suites (meta#197) share: a GameClients-level fake that counts every call and can hold one,
 * and a rig that runs the real app (real Postgres, real routes, real scheduler) against it.
 *
 * A suite swaps the app's game clients with
 * `jest.mock("../gameClients", () => ({ ...jest.requireActual("../gameClients"), createGameClients: () => jest.requireActual("../testSupport/pauseHarness").delegatingClients() }))`,
 * so no URL stub server is involved.
 */

import type { Express } from "express";
import type { Pool } from "pg";
import request from "supertest";
import { createPool, migrate } from "../db";
import { UpstreamCallError, type Contract, type MarketData, type ShipSnapshot, type SurveyData } from "../gameClients";
import type { PauseState } from "../pauseState";
import { ShipTaskRepo, type ShipTask } from "../shipTaskRepo";
import { bearer, machineBearer } from "./authTokens";
import { fakeGameClients, type FakeClients } from "./fakeGameClients";
import { forceFleetTick, stopBackgroundSchedulers } from "./appHooks";
import { createTestApp } from "./createTestApp";
import { databaseUrl } from "./databaseUrl";
import { FakeClock } from "./fakeClock";
import { resetDatabase } from "./resetDatabase";

export const SHIP = "MINING-1";
export const OTHER = "OTHER-7";
export const SYSTEM = "X1-TEST";
export const MARKET = "X1-TEST-MARKET";
export const BELT = "X1-TEST-BELT";
export const DEST = "X1-TEST-DEST";
export const T0 = new Date("2026-01-01T00:00:00Z");
export const BASE = "/api/automation/v1/autopilot";

/** Every GameClients method that reads and nothing else; the rest of a call log is a dispatch. */
const READS = new Set(["getFreshShipyard", "getShip", "getShips", "getKnownSystems", "getContracts", "getFreshMarket", "getStoredMarket", "getStoredMarkets", "getStoredWaypoints", "getStoredShipyard", "getStoredConstruction", "getOpportunities", "getSystemWaypoints", "getAgent", "getCopyStatus", "getCopyDifferences", "getEarnings"]);

export const contractOf = (id: string): Contract => ({
  id,
  factionSymbol: "COSMIC",
  type: "PROCUREMENT",
  terms: {
    deadline: "2026-06-01T00:00:00Z",
    payment: { onAccepted: 1000, onFulfilled: 19000 },
    deliver: [{ tradeSymbol: "IRON_ORE", destinationSymbol: DEST, unitsRequired: 2, unitsFulfilled: 0 }],
  },
  accepted: false,
  fulfilled: false,
  expiration: "2026-07-01T00:00:00Z",
  deadlineToAccept: "2026-02-01T00:00:00Z",
});

export const surveyOf = (): SurveyData => ({
  signature: "S-1",
  symbol: BELT,
  deposits: [{ symbol: "IRON_ORE" }],
  expiration: "2026-06-01T00:00:00Z",
  size: "SMALL",
});

/** A game that answers from memory and records every call, by method name, in order. */
export class FakeGame {
  readonly calls: string[] = [];
  /** The stored-copy reads a task read makes for `unable` (meta#355), told from the tick's by their timeout argument; kept out of `calls`, which pins what the tick does. */
  readonly taskReadCalls: string[] = [];
  ship: ShipSnapshot = {
    symbol: SHIP,
    nav: { systemSymbol: SYSTEM, waypointSymbol: MARKET, status: "IN_ORBIT", route: { arrival: T0.toISOString() } },
    cooldown: { expiration: null },
    fuel: { current: 100, capacity: 100 },
    cargo: { units: 0, capacity: 10, inventory: [] },
  };
  offered: Contract[] = [];
  /** market-service's stored row of a market (meta#394): null is no row (401), "failed" a read that fails. */
  stored: MarketData | null | "failed" = { symbol: MARKET, exchange: [{ symbol: "FUEL" }], tradeGoods: [{ symbol: "IRON_ORE", sellPrice: 3, purchasePrice: 5 }] };
  /** What navigate answers as arrival, and what survey/extract answer as cooldown expiration. */
  arrival = new Date(T0.getTime() + 600_000);
  cooldownEnds = new Date(T0.getTime() + 60_000);
  private readonly holds = new Map<string, Promise<void>>();
  private readonly releases: (() => void)[] = [];
  private readonly entered = new Map<string, number>();

  count(method: string): number {
    return this.calls.filter((c) => c === method).length;
  }
  dispatches(): string[] {
    return this.calls.filter((c) => !READS.has(c));
  }
  /** The next call of `method` records itself, then waits for `release()`. */
  hold(method: string): () => void {
    let release!: () => void;
    this.holds.set(method, new Promise<void>((r) => (release = r)));
    this.releases.push(release);
    return release;
  }
  /** Lets every held call go, so a failed test cannot leave a tick (and the abort draining it) stuck. */
  releaseAll(): void {
    for (const r of this.releases) r();
  }
  /** Resolves once a call of `method` has been made (and is held, if held). */
  async entering(method: string): Promise<void> {
    for (let i = 0; i < 1000 && (this.entered.get(method) ?? 0) === 0; i++) await new Promise((r) => setTimeout(r, 5));
    if ((this.entered.get(method) ?? 0) === 0) throw new Error(`${method} was never called`);
  }

  /** A live read lists what the stored row does: FUEL here unless a test says otherwise (meta#456). */
  private liveMarket(waypoint: string): MarketData {
    const exchange = this.stored === "failed" ? undefined : this.stored?.exchange;
    return { symbol: waypoint, exchange, tradeGoods: [{ symbol: "IRON_ORE", sellPrice: 3, purchasePrice: 5 }] };
  }

  private async record(method: string): Promise<void> {
    this.calls.push(method);
    this.entered.set(method, (this.entered.get(method) ?? 0) + 1);
    const held = this.holds.get(method);
    if (held !== undefined) {
      this.holds.delete(method);
      await held;
    }
  }

  /** Every method of both client types, by type: adding one to the real clients fails to compile here until it is counted too. */
  readonly clients: FakeClients = fakeGameClients(this.stubs() as unknown as Partial<FakeClients>);

  private stubs(): Record<Exclude<keyof FakeClients, "forWork">, (...args: never[]) => Promise<unknown>> {
    const counted =
      (method: string, answer: () => unknown = () => ({})) =>
      async () => {
        await this.record(method);
        return answer();
      };
    return {
      getShip: async (_symbol: string, timeoutMs?: number) => {
        if (timeoutMs !== undefined) {
          this.taskReadCalls.push("getShip");
          return structuredClone(this.ship);
        }
        return await counted("getShip", () => structuredClone(this.ship))();
      },
      getAgent: counted("getAgent", () => ({ credits: 100_000 })),
      getEarnings: counted("getEarnings"),
      getContracts: counted("getContracts", () => structuredClone(this.offered)),
      acceptContract: counted("acceptContract"),
      fulfillContract: counted("fulfillContract"),
      getSystemWaypoints: counted("getSystemWaypoints", () => [
        { symbol: MARKET, type: "PLANET", x: 0, y: 0, traits: [{ symbol: "MARKETPLACE" }] },
        { symbol: DEST, type: "PLANET", x: 20, y: 0, traits: [] },
        { symbol: BELT, type: "PLANET", x: 10, y: 0, traits: [] }, // a position for the sell ranking (meta#393), not a field the planner may mine
      ]),
      getFreshMarket: async (waypoint: string) => {
        await this.record("getFreshMarket");
        return this.liveMarket(waypoint);
      },
      getStoredMarket: async () => {
        await this.record("getStoredMarket");
        if (this.stored === "failed") throw new UpstreamCallError("stored market unread", "unavailable");
        return this.stored;
      },
      getOpportunities: async () => {
        await this.record("getOpportunities");
        return [];
      },
      getStoredMarkets: async () => {
        await this.record("getStoredMarkets");
        if (this.stored === "failed") throw new UpstreamCallError("stored markets unread", "unavailable");
        return this.stored === null ? [] : [this.stored];
      },
      orbit: counted("orbit"),
      dock: counted("dock"),
      navigate: counted("navigate", () => ({ data: { nav: { status: "IN_TRANSIT", route: { arrival: this.arrival.toISOString() } } } })),
      survey: counted("survey", () => ({ data: { surveys: [surveyOf()], cooldown: { expiration: this.cooldownEnds.toISOString() } } })),
      extractWithSurvey: counted("extractWithSurvey", () => ({
        data: { extraction: { yield: { symbol: "IRON_ORE", units: 3 } }, cooldown: { expiration: this.cooldownEnds.toISOString() } },
      })),
      siphon: counted("siphon", () => ({
        data: { siphon: { yield: { symbol: "LIQUID_HYDROGEN", units: 3 } }, cooldown: { expiration: this.cooldownEnds.toISOString() } },
      })),
      sell: counted("sell", () => ({ data: { transaction: { totalPrice: 15 } } })),
      refuel: counted("refuel"),
      purchase: counted("purchase"),
      deliverContract: counted("deliverContract"),
      supplyConstruction: counted("supplyConstruction"),
      finishCycle: counted("finishCycle"),
      getStoredWaypoints: counted("getStoredWaypoints", () => []),
      getStoredShipyard: counted("getStoredShipyard", () => null),
      getFreshShipyard: counted("getFreshShipyard", () => ({})),
      purchaseShip: counted("purchaseShip", () => undefined),
      negotiateContract: counted("negotiateContract"),
      getCopyStatus: counted("getCopyStatus"),
      reconcileCopy: counted("reconcileCopy"),
      refreshConstructionSite: counted("refreshConstructionSite"),
      getStoredConstruction: counted("getStoredConstruction", () => ({ symbol: "", site: null })),
      getCopyDifferences: counted("getCopyDifferences"),
      getShips: async (timeoutMs?: number) => {
        if (timeoutMs !== undefined) {
          this.taskReadCalls.push("getShips");
          return [structuredClone(this.ship)];
        }
        return await counted("getShips", () => [structuredClone(this.ship)])();
      },
      getKnownSystems: counted("getKnownSystems", () => [{ symbol: SYSTEM, charted: true }]), // meta#198: the planner plans only in a charted system
    };
  }
}

/** The game the next `createApp` talks to; set by the rig before the app exists. */
export const current: { game: FakeGame | null } = { game: null };

export const delegatingClients = (): FakeClients =>
  new Proxy({} as FakeClients, {
    get:
      (_t, prop: string, self: FakeClients) =>
      (...args: unknown[]) => {
        if (prop === "forWork") return self;
        if (current.game === null) return Promise.reject(new Error("no FakeGame installed"));
        return (current.game.clients as unknown as Record<string, (...a: unknown[]) => unknown>)[prop](...args);
      },
  });

export interface ShipTaskBody {
  shipSymbol: string;
  taskKind: string;
  phase: string;
  waitingUntil: string | null;
  asteroidWaypoint: string | null;
  contractId: string | null;
  tradeSymbol: string | null;
  manual: boolean;
  cycleRevenue: number;
  pauseState?: PauseState | null;
}

/** One app, one game, one clock, one Postgres pool. */
export class Rig {
  pool!: Pool;
  clock!: FakeClock;
  game!: FakeGame;
  app!: Express;
  private apps: Express[] = [];

  async start(): Promise<void> {
    this.pool = createPool(databaseUrl());
    await migrate(this.pool);
  }
  async stop(): Promise<void> {
    await this.pool.end();
  }
  /** A fresh database, clock, game and app (disarmed). */
  async reset(): Promise<void> {
    await resetDatabase(this.pool);
    this.clock = new FakeClock(T0);
    this.game = new FakeGame();
    current.game = this.game;
    this.app = createTestApp(this.pool, this.clock, {
      agentServiceUrl: "http://127.0.0.1:1",
      fleetServiceUrl: "http://127.0.0.1:1",
      navigationServiceUrl: "http://127.0.0.1:1",
      marketServiceUrl: "http://127.0.0.1:1",
      schedulerIntervalMs: 100_000, // never fires on its own; forceTick drives every tick
      replanIntervalMs: 300_000,
    });
    this.apps.push(this.app);
  }
  async close(): Promise<void> {
    this.game.releaseAll();
    for (const a of this.apps) {
      await request(a).post(`${BASE}/abort`).set("Authorization", bearer());
      await stopBackgroundSchedulers(a);
    }
    this.apps = [];
  }

  tasks = (): ShipTaskRepo => new ShipTaskRepo(this.pool, this.clock);
  tick = (times = 1): Promise<void> => (async () => { for (let i = 0; i < times; i++) await forceFleetTick(this.app); })();

  arm = (mode: "live" | "shadow" = "live") => request(this.app).post(`${BASE}/arm`).set("Authorization", bearer()).send({ mode });
  pause = () => request(this.app).post(`${BASE}/pause`).set("Authorization", bearer()).send({});
  abort = () => request(this.app).post(`${BASE}/abort`).set("Authorization", bearer()).send({});
  replan = () => request(this.app).post("/api/automation/v1/planner/replan").set("Authorization", machineBearer());
  take = (ship: string) => request(this.app).post(`${BASE}/ships/${ship}/manual`).set("Authorization", bearer()).send({});
  back = (ship: string) => request(this.app).post(`${BASE}/ships/${ship}/autopilot`).set("Authorization", bearer()).send({});

  /** Polls the status read until it says `status` (a request sent but not yet answered has taken effect when it does). */
  async untilStatus(status: string): Promise<void> {
    for (let i = 0; i < 1000; i++) {
      const res = await request(this.app).get(`${BASE}/status`);
      if ((res.body as { status: string }).status === status) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`status never became ${status}`);
  }

  /** Polls the event log until an event of `type` exists. */
  async untilEvent(type: string): Promise<void> {
    for (let i = 0; i < 1000; i++) {
      if ((await this.events(type)).length > 0) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`no ${type} event`);
  }

  async one(ship = SHIP): Promise<ShipTaskBody> {
    const res = await request(this.app).get(`${BASE}/ships/${ship}`);
    expect(res.status).toBe(200);
    return (res.body as { task: ShipTaskBody }).task;
  }
  async list(): Promise<ShipTaskBody[]> {
    const res = await request(this.app).get(`${BASE}/ships`);
    expect(res.status).toBe(200);
    return (res.body as { tasks: ShipTaskBody[] }).tasks;
  }
  async events(type: string): Promise<{ type: string; detail: Record<string, unknown> }[]> {
    const res = await request(this.app).get(`${BASE}/events?limit=1000`);
    return (res.body as { events: { type: string; detail: Record<string, unknown> }[] }).events.filter((e) => e.type === type);
  }

  /** Writes fields onto `ship`'s row (creating it idle first), straight to the table. */
  async seed(fields: Partial<ShipTask>, ship = SHIP): Promise<void> {
    const repo = this.tasks();
    const base = await repo.getOrCreate(ship);
    await repo.save({ ...base, ...fields });
  }
  async seedManual(ship = SHIP): Promise<void> {
    await this.pool.query(`UPDATE ship_task SET manual = true WHERE ship_symbol = $1`, [ship]);
  }

  /** The row and the list read, which must agree for every ship, with the game untouched by both. */
  async pauseStates(): Promise<Record<string, ShipTaskBody["pauseState"]>> {
    const before = this.game.calls.length;
    const all = await this.list();
    const out: Record<string, ShipTaskBody["pauseState"]> = {};
    for (const t of all) {
      const single = await this.one(t.shipSymbol);
      expect(single.pauseState).toBeDefined();
      expect(single.pauseState).toEqual(t.pauseState);
      out[t.shipSymbol] = t.pauseState;
    }
    expect(this.game.calls.length).toBe(before); // a read makes no call the tick would make; its only reads are the stored copy's, in `taskReadCalls`
    return out;
  }
}
