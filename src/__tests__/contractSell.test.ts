/**
 * @file A contract ship that carries other goods sells them first and never loops (meta#452): on the scheduler, tick by
 * tick, against one stub game whose markets the test sets.
 */

import type { Express } from "express";
import type { Pool } from "pg";
import request from "supertest";
import { ContractRepo } from "../contractRepo";
import { contractRoutine } from "../contractRoutine";
import { startContractTask } from "../contractTask";
import { createPool, migrate } from "../db";
import type { ShipSnapshot } from "../gameClients";
import { ShipTaskRepo, type ShipTask, type TaskPhase } from "../shipTaskRepo";
import { forceFleetTick, stopBackgroundSchedulers } from "../testSupport/appHooks";
import { bearer } from "../testSupport/authTokens";
import { createTestApp } from "../testSupport/createTestApp";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Recorded, type Stub } from "../testSupport/stubServers";
import { CONTRACT, DEST, MARKET, SHIP, T0, World, type Answer } from "../testSupport/world";

const BASE = "/api/automation/v1";

/** The one market buys `buys` besides selling the contract's good; `takes` caps what one sale moves. */
class Game {
  buys = ["COPPER", "GOLD"];
  takes = Infinity;
  constructor(readonly world: World) {}

  answer = (req: Recorded): Answer => {
    const url = req.url.split("?")[0];
    if (url.startsWith("/waypoints/")) {
      return {
        status: 200,
        body: {
          symbol: MARKET,
          exchange: [{ symbol: "FUEL" }],
          tradeGoods: ["IRON_ORE", ...this.buys].map((symbol) => ({ symbol, sellPrice: 50, purchasePrice: 10 })),
        },
      };
    }
    const action = url.slice(`/ships/${SHIP}/`.length);
    if (req.method === "POST" && (action === "sell" || action === "purchase") && !this.world.refused.has(action)) {
      const sent = JSON.parse(req.body) as { symbol?: string; tradeSymbol?: string; units: number };
      const good = sent.symbol ?? sent.tradeSymbol ?? "IRON_ORE";
      const units = action === "sell" ? -Math.min(sent.units, this.takes) : sent.units;
      this.hold(good, this.held(good) + units);
      return { status: 200, body: { data: { transaction: { totalPrice: Math.abs(units) * 10 } } } };
    }
    if (req.method === "POST" && url.endsWith("/deliver")) {
      const sent = JSON.parse(req.body) as { units: number };
      this.world.contract.terms.deliver[0].unitsFulfilled += sent.units;
      this.hold("IRON_ORE", this.held("IRON_ORE") - sent.units);
      return { status: 200, body: { contract: this.world.contract } };
    }
    return this.world.answer(req);
  };

  held(symbol: string): number {
    return this.world.ship.cargo.inventory.find((i) => i.symbol === symbol)?.units ?? 0;
  }
  hold(symbol: string, units: number): void {
    const { cargo } = this.world.ship;
    cargo.inventory = [...cargo.inventory.filter((i) => i.symbol !== symbol), ...(units > 0 ? [{ symbol, units }] : [])];
    cargo.units = cargo.inventory.reduce((n, i) => n + i.units, 0);
  }
}

describe("a contract ship with other goods aboard (meta#452)", () => {
  let pool: Pool;
  let clock: FakeClock;
  let world: World;
  let game: Game;
  let stub: Stub;
  let app: Express;

  const startApp = () =>
    createTestApp(pool, clock, {
      agentServiceUrl: stub.url,
      fleetServiceUrl: stub.url,
      navigationServiceUrl: stub.url,
      schedulerIntervalMs: 100_000,
      replanIntervalMs: 100_000_000,
    });
  const post = (path: string, body?: object) => request(app).post(`${BASE}/autopilot/${path}`).set("Authorization", bearer()).send(body);
  const arm = (mode = "live") => post("arm", { mode });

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
    game = new Game(world);
    stub = await startStub((req) => game.answer(req));
    app = startApp();
  });
  afterEach(async () => {
    await post("abort");
    await stopBackgroundSchedulers(app);
    await stub.close();
  });

  const tasks = () => new ShipTaskRepo(pool, clock);
  const contracts = () => new ContractRepo(pool, clock);
  const row = async (): Promise<ShipTask> => {
    const task = await tasks().get(SHIP);
    if (task === null) throw new Error("no row");
    return task;
  };
  const record = () =>
    contracts().record({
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
  /** A contract task as the planner writes it, or left at `phase` by the code before this change. */
  const seed = async (phase?: TaskPhase) => {
    await record();
    const claimed = await contracts().claim(CONTRACT);
    if (claimed === null) throw new Error("not claimed");
    const task = startContractTask(await tasks().getOrCreate(SHIP), claimed, world.ship as ShipSnapshot);
    await tasks().save(phase === undefined ? task : { ...task, phase, marketWaypoint: MARKET });
  };

  const events = async () =>
    (
      await pool.query<{ type: string }>("SELECT type FROM event_log WHERE type LIKE 'contract\\_%' AND type <> 'contract_accepted' ORDER BY id")
    ).rows.map((r) => r.type.slice("contract_".length));
  const posts = () =>
    stub.calls.filter((c) => c.method === "POST" && c.url.startsWith(`/ships/${SHIP}/`)).map((c) => c.url.slice(`/ships/${SHIP}/`.length));
  const sales = () => stub.calls.filter((c) => c.url.endsWith("/sell")).map((c) => (JSON.parse(c.body) as { symbol: string }).symbol);

  /** `count` ticks, each past any wait; no tick sends more than one action. */
  const run = async (count: number, before: () => Promise<unknown> = () => Promise.resolve()) => {
    for (let i = 0; i < count; i++) {
      await before();
      clock.advance(2_000);
      const sent = posts().length;
      await forceFleetTick(app);
      expect(posts().length - sent).toBeLessThanOrEqual(1);
    }
  };
  /** The mark of the loop: a purchase skipped and a delivery skipped, over and over. */
  const expectNoLoop = async () => {
    const skips = (await events()).filter((e) => e === "purchase_skipped" || e === "deliver_skipped");
    expect(skips.length).toBeLessThanOrEqual(1);
  };

  it("sells a full hold, then buys a full load and delivers it", async () => {
    game.hold("COPPER", 30);
    game.hold("GOLD", 10);
    await arm();
    await seed();
    expect((await row()).phase).toBe("CONTRACT_TRAVEL_TO_SELL");

    await run(16);

    expect(sales()).toEqual(["COPPER", "GOLD"]);
    expect(world.contract.terms.deliver[0].unitsFulfilled).toBeGreaterThanOrEqual(40);
    expect(await events()).toEqual(expect.arrayContaining(["market_selected", "sell", "sell_done", "purchase", "deliver"]));
    await expectNoLoop();
  });

  it("keeps the contract's good, also above what is owed, and buys only the rest", async () => {
    game.hold("IRON_ORE", 10);
    game.hold("COPPER", 30);
    await arm();
    await seed();

    await run(10);

    expect(sales()).toEqual(["COPPER"]);
    const bought = stub.calls.find((c) => c.url.endsWith("/purchase"));
    expect(JSON.parse(bought?.body ?? "{}")).toMatchObject({ units: 30 });
  });

  it("keeps a full hold of the contract's good above what is owed", async () => {
    world.contract.terms.deliver[0].unitsRequired = 20;
    game.hold("IRON_ORE", 40);
    await arm();
    await record();
    const claimed = await contracts().claim(CONTRACT);
    if (claimed === null) throw new Error("not claimed");
    await tasks().save(startContractTask(await tasks().getOrCreate(SHIP), { ...claimed, unitsRequired: 20 }, world.ship as ShipSnapshot));

    expect((await row()).phase).toBe("CONTRACT_TRAVEL_TO_MARKET");
  });

  it.each(["CONTRACT_PURCHASE", "CONTRACT_DELIVER", "CONTRACT_TRAVEL_TO_DESTINATION", "CONTRACT_TRAVEL_TO_MARKET"] as const)(
    "gets a task left at %s with a full hold out of the loop",
    async (phase) => {
      game.hold("COPPER", 40);
      await arm();
      await seed(phase);

      await run(20);

      expect(sales()).toEqual(["COPPER"]);
      expect((await events()).filter((e) => e === "purchase").length).toBeGreaterThanOrEqual(1);
      expect((await events()).filter((e) => e === "purchase_skipped").length).toBeLessThanOrEqual(1);
      expect((await events()).filter((e) => e === "deliver_skipped").length).toBeLessThanOrEqual(1);
    }
  );

  it("goes on after a restart before every tick", async () => {
    game.hold("COPPER", 30);
    game.hold("GOLD", 10);
    await arm();
    await seed();
    const phases = new Set<string>();

    await run(20, async () => {
      phases.add((await row()).phase);
      await post("abort"); // lets the dispatch lock go, as a stopped process does
      await stopBackgroundSchedulers(app);
      app = startApp();
      await arm();
    });

    expect(sales()).toEqual(["COPPER", "GOLD"]);
    expect([...phases]).toEqual(expect.arrayContaining(["CONTRACT_TRAVEL_TO_SELL", "CONTRACT_SELL", "CONTRACT_PURCHASE"]));
    await expectNoLoop();
  });

  it("sells the rest of a sale the game only took part of", async () => {
    game.takes = 15;
    game.hold("COPPER", 40);
    await arm();
    await seed();

    await run(14);

    expect(sales()).toEqual(["COPPER", "COPPER", "COPPER"]);
    expect(await events()).toContain("purchase");
    await expectNoLoop();
  });

  it("gives the contract up after a sale the game keeps refusing, and buys nothing", async () => {
    world.refused.set("sell", 400);
    game.hold("COPPER", 40);
    await arm();
    await seed();

    await run(40);

    expect((await row()).contractId).toBeNull();
    expect((await contracts().get(CONTRACT))?.status).toBe("accepted");
    expect(posts()).not.toContain("purchase");
    expect(await events()).not.toContain("purchase_skipped");
  });

  /** Releases, then many ticks and replans: nothing more is bought, sold or assigned. */
  const expectReleased = async () => {
    expect((await events()).filter((e) => e === "cargo_unsellable")).toHaveLength(1);
    expect(await row()).toMatchObject({ contractId: null });
    expect((await contracts().get(CONTRACT))?.status).toBe("accepted");
    const sent = posts().length;
    await run(10, () => {
      clock.advance(4_000_000);
      return post("replan");
    });
    expect((await row()).contractId).toBeNull();
    expect(posts().filter((p, i) => i >= sent && (p === "purchase" || p === "sell"))).toEqual([]);
    await expectNoLoop();
  };

  it("releases the contract when no market buys what fills the hold, until the hold has room", async () => {
    game.buys = [];
    game.hold("COPPER", 40);
    await arm();
    await seed();

    await run(2);

    await expectReleased();

    game.hold("COPPER", 0);
    await run(6, () => {
      clock.advance(4_000_000);
      return post("replan");
    });
    expect((await row()).contractId).toBe(CONTRACT);
  });

  it("releases it when the market stops buying on the way", async () => {
    game.hold("COPPER", 40);
    await arm();
    await seed();
    await run(2); // the pick, the arrival
    game.buys = [];

    await run(6);

    await expectReleased();
  });

  it("works with the room left when no market buys the rest", async () => {
    game.buys = ["GOLD"];
    game.hold("COPPER", 20);
    game.hold("GOLD", 10);
    await arm();
    await seed();

    await run(14);

    expect(sales()).toEqual(["GOLD"]);
    const bought = stub.calls.find((c) => c.url.endsWith("/purchase"));
    expect(JSON.parse(bought?.body ?? "{}")).toMatchObject({ units: 20 });
    expect(await events()).toContain("deliver");
    await expectNoLoop();
  });

  it("goes on from a selling leg in a confirmed cycle: one press sells, buys and delivers", async () => {
    game.hold("COPPER", 40);
    await arm("shadow");
    await seed();
    const res = await request(app).get(`${BASE}/planner/evaluation`).query({ ships: SHIP }).set("Authorization", bearer());
    const [{ proposal, stamp }] = (res.body as { evaluations: { proposal: object | null; stamp: string }[] }).evaluations;
    expect(proposal).toEqual({ kind: "contract", target: CONTRACT });

    await request(app)
      .post(`${BASE}/autopilot/ships/${SHIP}/cycle`)
      .set("Authorization", bearer())
      .send({ ...proposal, proposal: true, stamp })
      .expect(200);
    await run(14);

    expect(sales()).toEqual(["COPPER"]);
    expect(await events()).toContain("deliver");
    expect((await row()).contractId).toBeNull();
  });

  it("offers no contract cycle that a press would refuse for the full hold", async () => {
    game.hold("COPPER", 40);
    await record();
    await arm("shadow");

    const res = await request(app).get(`${BASE}/planner/evaluation`).query({ ships: SHIP }).set("Authorization", bearer());
    const [evaluation] = (res.body as { evaluations: { proposal: { kind: string } | null; options: { kind: string }[] }[] }).evaluations;

    expect(evaluation.options.map((o) => o.kind)).not.toContain("contract");
    expect(evaluation.proposal?.kind).not.toBe("contract");
  });

  it("leads from every switch to a call step, so no sale or delivery can lose its result", () => {
    const tasks = contractRoutine.do.flatMap((entry) => Object.entries(entry));
    const calls = tasks.filter(([, body]) => "call" in body).map(([name]) => name);
    const switches = tasks.flatMap(([, body]) => ("switch" in body ? [body.switch.flatMap((c) => Object.values(c))] : []));

    expect(switches).toHaveLength(2);
    for (const cases of switches) {
      expect(cases.at(-1)?.when).toBeUndefined();
      for (const { then } of cases) expect(calls).toContain(then);
    }
  });

  it("decides the same in shadow and sends no sale", async () => {
    game.hold("COPPER", 40);
    await record();
    await arm("shadow");

    await run(5);

    const { rows } = await pool.query<{ detail: { contractId?: string } }>("SELECT detail FROM event_log WHERE type = 'planner_shadow_assignment'");
    expect(rows.map((r) => r.detail.contractId)).toEqual([CONTRACT]);
    expect(posts()).toEqual([]);
  });
});
