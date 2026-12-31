/**
 * @file meta#484: the press. The route over the real game clients against one recording HTTP stub, over real Postgres.
 * Every refusal shows that nothing was written or sent, and the same rig starts a cycle once it may.
 */

import type { Express } from "express";
import type { Pool } from "pg";
import request from "supertest";
import { startConfirmedCycle } from "../confirmedCycles";
import { ContractRepo, type ContractRecord } from "../contractRepo";
import { startContractTask } from "../contractTask";
import { createPool, migrate } from "../db";
import { autopilotRestored, stopSchedulers } from "../server";
import { isIdle, ShipTaskRepo, type ShipTask } from "../shipTaskRepo";
import { forceFleetTick, stopBackgroundSchedulers } from "../testSupport/appHooks";
import { withTransaction } from "../transaction";
import { bearer, bearerWithoutScope, fleetControlOnlyBearer, inactiveBearer, machineBearer } from "../testSupport/authTokens";
import { createTestApp } from "../testSupport/createTestApp";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Stub } from "../testSupport/stubServers";
import { BELT, CONTRACT, DEST, MARKET, SHIP, T0, World, type Answer } from "../testSupport/world";

const BASE = "/api/automation/v1/autopilot";
const OTHER = "OTHER-2";

interface Option {
  kind: string;
  target: string;
}
interface Evaluation {
  stamp: string;
  status: string;
  proposal: Option | null;
  options: Option[];
  offOptions: Option[];
}
interface PressBody {
  kind: string;
  target: string;
  proposal: boolean;
  stamp: string;
}

describe("the press (meta#484)", () => {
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
    world.releaseAll();
    for (const a of apps) {
      await request(a).post(`${BASE}/abort`).set("Authorization", bearer());
      await stopBackgroundSchedulers(a);
    }
    await stub.close();
  });

  const newApp = async (): Promise<Express> => {
    const app = createTestApp(pool, clock, {
      agentServiceUrl: stub.url,
      fleetServiceUrl: stub.url,
      navigationServiceUrl: stub.url,
      marketServiceUrl: stub.url,
      schedulerIntervalMs: 100_000,
      replanIntervalMs: 100_000_000,
    });
    apps.push(app);
    await autopilotRestored(app);
    return app;
  };
  const post = (app: Express, path: string, body: object = {}) => request(app).post(`${BASE}/${path}`).set("Authorization", bearer()).send(body);
  const arm = (app: Express, mode: "live" | "shadow" = "shadow") => post(app, "arm", { mode });
  const startApp = async (mode: "live" | "shadow" = "shadow"): Promise<Express> => {
    const app = await newApp();
    await arm(app, mode);
    return app;
  };
  /** The old process stops without an abort; the new one restores from the same database. */
  const restart = async (app: Express): Promise<Express> => {
    await stopSchedulers(app);
    apps = apps.filter((a) => a !== app);
    return newApp();
  };
  const tick = async (app: Express, times = 1) => {
    for (let i = 0; i < times; i++) {
      await forceFleetTick(app);
      clock.advance(5000);
    }
  };
  const until = async (app: Express, done: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 200; i++) {
      if (await done()) return;
      await tick(app);
    }
    throw new Error("never done");
  };

  const evaluate = async (app: Express, ship = SHIP): Promise<Evaluation> => {
    const res = await request(app).get("/api/automation/v1/planner/evaluation").query({ ships: ship });
    return (res.body as { evaluations: Evaluation[] }).evaluations[0];
  };
  const press = (app: Express, body: object, ship = SHIP, auth = bearer()) =>
    request(app).post(`${BASE}/ships/${ship}/cycle`).set("Authorization", auth).send(body);
  /** What the interface sends for the proposal it shows. */
  const proposed = async (app: Express): Promise<PressBody> => {
    const { proposal, stamp } = await evaluate(app);
    if (proposal === null) throw new Error("no proposal");
    return { ...proposal, proposal: true, stamp };
  };
  const other = async (app: Express, kind: string, target: string): Promise<PressBody> => ({ kind, target, proposal: false, stamp: (await evaluate(app)).stamp });
  const refusal = async (app: Express, body: object, ship = SHIP) => {
    const res = await press(app, body, ship);
    return { status: res.status, message: (res.body as { error?: { message: string } }).error?.message };
  };
  const conflict = (message: string) => ({ status: 409, message });

  const tasks = () => new ShipTaskRepo(pool, clock);
  const row = async (ship = SHIP): Promise<ShipTask> => {
    const task = await tasks().get(ship);
    if (task === null) throw new Error("no row");
    return task;
  };
  const stored = async (): Promise<unknown[]> => [
    ...(await pool.query<Record<string, unknown>>("SELECT * FROM ship_task ORDER BY ship_symbol")).rows,
    ...(await pool.query<Record<string, unknown>>("SELECT * FROM contract ORDER BY contract_id")).rows,
  ];
  const contractRow = async () =>
    (await pool.query<{ status: string; units_required: number }>("SELECT status, units_required FROM contract WHERE contract_id = $1", [CONTRACT])).rows[0];
  const posts = () => stub.calls.filter((c) => c.method === "POST");
  const sent = (action: string) => posts().filter((c) => c.url.endsWith(`/${action}`));
  const events = async (type: string) =>
    (await pool.query<{ detail: Record<string, unknown> }>("SELECT detail FROM event_log WHERE type = $1 ORDER BY id", [type])).rows.map((r) => r.detail);
  const endings = async () => (await events("cycle_ended")).map((e) => e.outcome);
  const confirmations = async () => events("cycle_confirmed");

  /** An accepted contract nobody works: what a press can claim. */
  const seedOffer = async (unitsRequired = 100, fields: Partial<ContractRecord> = {}) => {
    world.contract.terms.deliver[0].unitsRequired = unitsRequired;
    await new ContractRepo(pool, clock).record({
      contractId: CONTRACT,
      tradeSymbol: "IRON_ORE",
      destinationWaypoint: DEST,
      unitsRequired,
      totalPayment: 91_000,
      status: "accepted",
      expectedProfit: 80_000,
      cycleHours: 1,
      travelDistance: 40,
      procurementMarket: MARKET,
      operatorAccepted: false,
      ...fields,
    });
  };
  /** A contract task in the row that no press started: what Live leaves behind. */
  const seedTask = async (fields: Partial<ShipTask> = {}, unitsRequired = 100) => {
    await seedOffer(unitsRequired);
    const claimed = await new ContractRepo(pool, clock).claim(CONTRACT);
    if (claimed === null) throw new Error("not claimed");
    await tasks().save({ ...startContractTask(await tasks().getOrCreate(SHIP), claimed), ...fields });
  };
  const setKnob = (name: string, value: number) => pool.query("UPDATE knob SET value = $2 WHERE name = $1", [name, value]);
  const override = (path: string, answer: () => Answer) => {
    const inner = world.answer;
    world.answer = (req) => (req.url.split("?")[0] === path ? answer() : inner(req));
  };
  /** Pressed, bought, and restarted on the way to the delivery. */
  const interruptedWithGoods = async () => {
    let app = await startApp();
    await seedOffer();
    await press(app, await proposed(app)).expect(200);
    await until(app, async () => (await row()).phase === "CONTRACT_TRAVEL_TO_DESTINATION");
    app = await restart(app);
    return app;
  };

  describe("who may press", () => {
    it.each<[string, string | null, number]>([
      ["no token", null, 401],
      ["a dead token", inactiveBearer(), 401],
      ["a signed-in visitor", bearerWithoutScope(), 403],
      ["the service's own machine token", machineBearer(), 403],
      ["a machine with fleet:control", bearer({ sub: "mch_x", kind: "machine", scopes: ["fleet:control"] }), 403],
    ])("refuses %s and writes nothing", async (_who, auth, status) => {
      const app = await startApp();
      await seedOffer();
      const body = await proposed(app);
      const before = await stored();

      const call = request(app).post(`${BASE}/ships/${SHIP}/cycle`).send(body);
      expect((await (auth === null ? call : call.set("Authorization", auth))).status).toBe(status);

      expect(await stored()).toEqual(before);
      expect(await confirmations()).toEqual([]);
      await press(app, body, SHIP, fleetControlOnlyBearer()).expect(200);
    });

    it.each([
      ["no body", {}],
      ["an unknown kind", { kind: "trade", target: "x", proposal: true, stamp: "0" }],
      ["no target", { kind: "mining", proposal: true, stamp: "0" }],
      ["no stamp", { kind: "mining", target: BELT, proposal: true }],
      ["proposal not a boolean", { kind: "mining", target: BELT, proposal: "yes", stamp: "0" }],
    ])("answers 400 for %s", async (_name, body) => {
      const app = await startApp();
      expect((await press(app, body)).status).toBe(400);
    });
  });

  describe("a press that starts", () => {
    it("sends nothing itself, then runs one cycle of the proposal and records it", async () => {
      const app = await startApp();
      await seedOffer();

      const res = await press(app, await proposed(app));

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ task: { shipSymbol: SHIP, contractId: CONTRACT, confirmedCycle: "running" } });
      expect(posts()).toEqual([]);
      await until(app, async () => isIdle(await row()));
      await tick(app, 20);
      expect(sent("purchase")).toHaveLength(1);
      expect(sent("deliver")).toHaveLength(1);
      expect(await contractRow()).toEqual({ status: "accepted", units_required: 60 });
      expect(await endings()).toEqual(["completed"]);
      expect(await confirmations()).toEqual([expect.objectContaining({ shipSymbol: SHIP, kind: "contract", target: CONTRACT, continued: false, actor: "user_2TestOperator" })]);
    });

    it("answers outdated for the same request after the cycle ended, and for a page read before a restart", async () => {
      let app = await startApp();
      await seedOffer();
      const body = await proposed(app);
      await press(app, body).expect(200);
      const running = { ...body, proposal: false, stamp: (await evaluate(app)).stamp };
      await until(app, async () => isIdle(await row()));

      expect(await refusal(app, body)).toEqual(conflict("outdated"));
      app = await restart(app);
      await arm(app);
      expect(await refusal(app, running)).toEqual(conflict("outdated"));
      expect(sent("purchase")).toHaveLength(1);
    });

    it("is one cycle for two identical presses at once, during a tick and after a pause", async () => {
      const app = await startApp();
      await seedOffer();
      const body = await proposed(app);

      const [first, second] = await Promise.all([press(app, body), press(app, body)]);
      await tick(app);
      const third = await press(app, body);
      await post(app, "pause");
      const fourth = await press(app, body);

      expect([first.status, second.status, third.status, fourth.status]).toEqual([200, 200, 200, 200]);
      await arm(app);
      await until(app, async () => isIdle(await row()));
      expect(await confirmations()).toHaveLength(1);
      expect(sent("purchase")).toHaveLength(1);
    });

    it("refuses another press for a running ship: outdated with an old stamp, else already-running", async () => {
      const app = await startApp();
      world.fieldType = "ASTEROID_FIELD";
      await seedOffer();
      const body = await proposed(app);
      await press(app, body).expect(200);

      expect(await refusal(app, { ...body, kind: "mining", target: BELT })).toEqual(conflict("outdated"));
      expect(await refusal(app, await other(app, "mining", BELT))).toEqual(conflict("already-running"));
      expect(await evaluate(app)).toMatchObject({ proposal: null });
    });

    it("starts a listed option that is not the proposal, a switched-off kind included", async () => {
      await setKnob("mine.taskWeight", 0);
      world.fieldType = "ASTEROID_FIELD";
      const app = await startApp();
      const { offOptions } = await evaluate(app);
      expect(offOptions.map((o) => o.kind)).toEqual(["mining"]);

      await press(app, await other(app, "mining", BELT)).expect(200);
      await until(app, async () => isIdle(await row()));

      expect(sent("sell")).toHaveLength(1);
      expect(await endings()).toEqual(["completed"]);
    });

    it("lists a hand-accepted contract before mining among the switched-off", async () => {
      await setKnob("mine.taskWeight", 0);
      await setKnob("contract.taskWeight", 0);
      world.fieldType = "ASTEROID_FIELD";
      const app = await startApp();
      await seedOffer(100, { operatorAccepted: true, expectedProfit: 1 });

      expect((await evaluate(app)).offOptions.map((o) => o.kind)).toEqual(["contract", "mining"]);
    });

    it("starts a scout assignment", async () => {
      await resetDatabase(pool, { enableScouting: true });
      const app = await startApp();
      const scout = (await evaluate(app)).options.find((o) => o.kind === "scout");
      if (scout === undefined) throw new Error("no scout option");

      await press(app, await other(app, "scout", scout.target)).expect(200);
      await until(app, async () => isIdle(await row()));

      expect(await endings()).toEqual(["completed"]);
    });

    it("lowers what a new claim owes to what the game still does, and fulfils in the same cycle", async () => {
      const app = await startApp();
      await seedOffer(100);
      world.contract.terms.deliver[0].unitsFulfilled = 70;

      await press(app, await proposed(app)).expect(200);
      await until(app, async () => isIdle(await row()));

      expect(sent("purchase")).toHaveLength(1);
      expect(JSON.parse(sent("purchase")[0].body)).toMatchObject({ units: 30 });
      expect(sent("fulfill")).toHaveLength(1);
      expect(await contractRow()).toEqual({ status: "fulfilled", units_required: 30 });
    });
  });

  describe("refusals: nothing written, nothing sent", () => {
    const BODY = { kind: "contract", target: CONTRACT, proposal: false, stamp: "0" };
    /** An arrangement that leaves the request as it is. */
    const act = async (done: unknown): Promise<undefined> => {
      await done;
    };
    const cases: [string, (app: Express) => Promise<object | undefined>][] = [
      ["disarmed", (app) => act(post(app, "abort"))],
      ["live", (app) => act(arm(app, "live"))],
      ["paused", (app) => act(post(app, "pause"))],
      ["outdated", () => Promise.resolve({ ...BODY, stamp: "1" })],
      ["manual", (app) => act(post(app, `ships/${SHIP}/manual`))],
      ["unknown-ship", () => act(world.ships.delete(SHIP))],
      ["system-not-charted", () => {
        override("/systems", () => ({ status: 200, body: { data: [] } }));
        return act(null);
      }],
      ["cannot-do", () => act((world.ship.cargo.capacity = 0))],
      ["pinned", (app) => act(post(app, `ships/${SHIP}/pin`, { kind: "scout" }))],
      ["proposal-changed", () => Promise.resolve({ ...BODY, target: "another", proposal: true })],
      ["not-offered", () => Promise.resolve({ ...BODY, target: "another" })],
    ];

    it.each(cases)("%s", async (code, arrange) => {
      const app = await startApp();
      await seedOffer();
      await press(app, { ...BODY, stamp: "99" }).expect(409); // the route answers before the arrangement
      const body = (await arrange(app)) ?? BODY;
      const before = await stored();
      const sentBefore = posts().length;

      expect(await refusal(app, body)).toEqual(conflict(code));

      expect(await stored()).toEqual(before);
      expect(await confirmations()).toEqual([]);
      expect(posts()).toHaveLength(sentBefore);
    });

    it("starts the same request when nothing is in the way", async () => {
      const app = await startApp();
      await seedOffer();
      await press(app, BODY).expect(200);
    });

    it("never accepts a contract: an offer nobody accepted is not offered", async () => {
      const app = await startApp();
      world.addOffer("cmoffer000000000000000001");

      expect(await refusal(app, await other(app, "contract", "cmoffer000000000000000001"))).toEqual(conflict("not-offered"));
      expect(sent("accept")).toEqual([]);
    });

    it("holds the reserve floor", async () => {
      await setKnob("credit.reserveFloor", 995_000);
      const app = await startApp();
      await seedOffer();

      expect(await refusal(app, await other(app, "contract", CONTRACT))).toEqual(conflict("not-offered"));
    });

    it.each([
      ["fulfilled", () => (world.contract.fulfilled = true)],
      ["past its deadline", () => (world.contract.terms.deadline = "2020-01-01T00:00:00Z")],
      ["missing from the copy", () => (world.contract.id = "gone")],
    ])("refuses a contract the copy shows %s", async (_name, arrange) => {
      const app = await startApp();
      await seedOffer();
      arrange();

      expect(await refusal(app, await other(app, "contract", CONTRACT))).toEqual(conflict("not-offered"));
      expect(posts()).toEqual([]);
    });

    it("takes a contract for a hold other goods fill, which it sells first (meta#452)", async () => {
      const app = await startApp();
      await seedOffer();
      world.ship.cargo.units = world.ship.cargo.capacity;
      world.ship.cargo.inventory = [{ symbol: "COPPER", units: world.ship.cargo.capacity }];

      await press(app, await other(app, "contract", CONTRACT)).expect(200);

      expect((await row()).phase).toBe("CONTRACT_TRAVEL_TO_SELL");
    });

    it.each([
      [503, 503],
      [500, 502],
    ])("answers %i from the contracts read as %i, not as a refusal", async (upstream, status) => {
      const app = await startApp();
      await seedOffer();
      const body = await proposed(app);
      const before = await stored();
      override("/copy/contracts", () => ({ status: upstream, body: { error: { message: "no" } } }));

      expect((await press(app, body)).status).toBe(status);
      expect(await stored()).toEqual(before);
    });

    it("answers 503 and writes nothing when the row is locked, and an abort gets through", async () => {
      const app = await startApp();
      await seedOffer();
      await tasks().getOrCreate(SHIP);
      const body = await proposed(app);
      const locker = await pool.connect();
      try {
        await locker.query("BEGIN");
        await locker.query("SELECT 1 FROM ship_task WHERE ship_symbol = $1 FOR UPDATE", [SHIP]);
        const pressing = press(app, body).then((r) => r);
        // The abort is sent once the press's write waits for the row.
        const waiting = "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'";
        while ((await pool.query(waiting)).rowCount === 0) await new Promise((r) => setImmediate(r));
        const aborted = await post(app, "abort");

        expect(aborted.status).toBe(200);
        expect((await pressing).status).toBe(503);
      } finally {
        await locker.query("ROLLBACK");
        locker.release();
      }
      expect(await confirmations()).toEqual([]);
      expect(posts()).toEqual([]);
    }, 15_000);
  });

  describe("an interrupted task", () => {
    it("is continued after a restart with the same identity and no second purchase", async () => {
      const app = await interruptedWithGoods();
      await arm(app);
      const before = posts().length;
      await tick(app, 10);
      expect(posts()).toHaveLength(before);
      const body = await proposed(app);
      expect(body).toMatchObject({ kind: "contract", target: CONTRACT });

      await press(app, body).expect(200);
      await until(app, async () => isIdle(await row()));

      const [first, second] = await confirmations();
      expect(second).toMatchObject({ cycle: first.cycle, continued: true });
      expect(sent("purchase")).toHaveLength(1);
      expect(sent("deliver")).toHaveLength(1);
      expect(await endings()).toEqual(["completed"]);
    });

    it("is continued when the press is restarted before the first action", async () => {
      let app = await startApp();
      await seedOffer();
      await press(app, await proposed(app)).expect(200);
      app = await restart(app);
      await arm(app);
      await tick(app, 5);
      expect(posts()).toEqual([]);

      await press(app, await proposed(app)).expect(200);
      await until(app, async () => isIdle(await row()));

      expect(sent("purchase")).toHaveLength(1);
      expect(await endings()).toEqual(["completed"]);
    });

    it.each([
      ["sold by hand meanwhile", 0, 0],
      ["still aboard", 40, 1],
    ])("never buys again after a lost purchase answer, the goods %s", async (_name, aboard, deliveries) => {
      let app = await startApp();
      await seedOffer();
      world.lost.add("purchase");
      await press(app, await proposed(app)).expect(200);
      await until(app, () => sent("purchase").length === 1);
      app = await restart(app);
      await arm(app);
      world.load(world.ship, aboard);

      await press(app, await proposed(app)).expect(200);
      await until(app, async () => isIdle(await row()));
      await tick(app, 10);

      expect(sent("purchase")).toHaveLength(1);
      expect(sent("deliver")).toHaveLength(deliveries);
      expect(await endings()).toEqual(["completed"]);
    });

    it("is only the fulfil when everything was delivered", async () => {
      const app = await startApp();
      await seedTask({ phase: "CONTRACT_FULFILL", unitsDelivered: 100 });
      world.contract.terms.deliver[0].unitsFulfilled = 100;

      await press(app, await proposed(app)).expect(200);
      await until(app, async () => isIdle(await row()));

      expect(posts().map((c) => c.url)).toEqual([`/contracts/${CONTRACT}/fulfill`]);
    });

    it.each(["CONTRACT_TRAVEL_TO_MARKET", "CONTRACT_PURCHASE"] as const)("buys nothing with part of the load aboard, left at %s", async (phase) => {
      const app = await startApp();
      await seedTask({ phase });
      world.load(world.ship, 10);

      await press(app, await other(app, "contract", CONTRACT)).expect(200);
      await until(app, async () => isIdle(await row()));

      expect(sent("purchase")).toEqual([]);
    });

    it("is only the fulfil when all was delivered by hand before the fulfil phase", async () => {
      const app = await startApp();
      await seedTask({ phase: "CONTRACT_TRAVEL_TO_MARKET" });
      world.contract.terms.deliver[0].unitsFulfilled = 100;

      await press(app, await other(app, "contract", CONTRACT)).expect(200);
      await until(app, async () => isIdle(await row()));

      expect(posts().map((c) => c.url)).toEqual([`/contracts/${CONTRACT}/fulfill`]);
    });

    it("owes what the task delivered plus what the game still wants", async () => {
      const app = await startApp();
      await seedTask({ unitsDelivered: 40 });
      world.contract.terms.deliver[0].unitsFulfilled = 80; // 40 by this task, 40 by hand

      await press(app, await proposed(app)).expect(200);

      expect(await contractRow()).toEqual({ status: "assigned", units_required: 60 });
      expect((await confirmations())[0]).toMatchObject({ continued: true });
    });

    it.each([
      ["counts its own committed spend once", 985_000, 200],
      ["holds the reserve floor", 995_000, 409],
    ])("%s before an unbought purchase", async (_name, floor, status) => {
      await setKnob("credit.reserveFloor", floor);
      const app = await startApp();
      await seedTask();

      expect((await press(app, await other(app, "contract", CONTRACT))).status).toBe(status);
    });

    it.each([
      ["a press as another option", false],
      ["a press as the proposal", true],
    ])("fulfilled by hand: %s is refused and ends the cycle", async (_name, asProposal) => {
      const app = await interruptedWithGoods();
      await arm(app);
      world.contract.fulfilled = true;

      const res = await refusal(app, { kind: "contract", target: CONTRACT, proposal: asProposal, stamp: (await evaluate(app)).stamp });

      expect(res).toEqual(conflict("not-offered"));
      expect(isIdle(await row())).toBe(true);
      expect((await contractRow()).status).toBe("fulfilled");
      expect(await endings()).toEqual(["completed"]);
    });

    it("writes nothing for an expired contract", async () => {
      const app = await interruptedWithGoods();
      await arm(app);
      world.contract.terms.deadline = "2020-01-01T00:00:00Z";
      const before = await stored();

      expect(await refusal(app, await other(app, "contract", CONTRACT))).toEqual(conflict("not-offered"));
      expect(await stored()).toEqual(before);
    });

    it.each([
      ["released", () => undefined, { status: "accepted", units_required: 100 }],
      ["settled when the copy shows it fulfilled", () => (world.contract.fulfilled = true), { status: "fulfilled", units_required: 100 }],
      ["never offered again when expired", () => (world.contract.terms.deadline = "2020-01-01T00:00:00Z"), { status: "assigned", units_required: 100 }],
    ])("is replaced by other work, its contract %s", async (_name, arrange, contract) => {
      world.fieldType = "ASTEROID_FIELD";
      const app = await interruptedWithGoods();
      await arm(app);
      arrange();

      await press(app, await other(app, "mining", BELT)).expect(200);

      expect(await contractRow()).toEqual(contract);
      expect(await endings()).toEqual(["replaced"]);
      expect(await row()).toMatchObject({ taskKind: "mining", asteroidWaypoint: BELT, contractId: null });
      const [first, second] = await confirmations();
      expect(second.cycle).not.toBe(first.cycle);
      expect(world.ship.cargo.units).toBe(40);
    });

    it("proposes what the planner would assign when it cannot go on", async () => {
      world.fieldType = "ASTEROID_FIELD";
      const app = await startApp();
      await seedTask();
      world.contract.terms.deadline = "2020-01-01T00:00:00Z";

      expect((await evaluate(app)).proposal).toEqual({ kind: "mining", target: BELT });
      await arm(app, "live");
      expect((await evaluate(app)).proposal).toBeNull();
    });
  });

  describe("replacing an interrupted contract under a tight floor", () => {
    /** The floor leaves the fleet's money for other work, but not with this contract's own spend held back twice. */
    const stuck = async (deadline?: string) => {
      await setKnob("credit.reserveFloor", 995_000);
      world.fieldType = "ASTEROID_FIELD";
      const app = await startApp();
      await seedTask();
      if (deadline !== undefined) world.contract.terms.deadline = deadline;
      return app;
    };

    it.each([
      ["cannot afford to go on", undefined],
      ["expired", "2020-01-01T00:00:00Z"],
    ])("offers and starts other work when the contract %s", async (_name, deadline) => {
      const app = await stuck(deadline);
      expect(await evaluate(app)).toMatchObject({ proposal: { kind: "mining", target: BELT }, options: [expect.objectContaining({ kind: "mining" })] });
      expect(await refusal(app, await other(app, "contract", CONTRACT))).toEqual(conflict("not-offered"));

      await press(app, await proposed(app)).expect(200);

      expect(await endings()).toEqual([]);
      expect(await row()).toMatchObject({ taskKind: "mining", asteroidWaypoint: BELT });
    });

    it("lists the switched-off kinds under the same rule", async () => {
      await setKnob("mine.taskWeight", 0);
      const app = await stuck();

      expect((await evaluate(app)).offOptions.map((o) => o.kind)).toEqual(["mining"]);
    });

    it("still holds back what other ships have yet to buy", async () => {
      world.addShip(OTHER);
      const app = await stuck();
      const contracts = new ContractRepo(pool, clock);
      const own = await contracts.get(CONTRACT);
      if (own === null) throw new Error("no contract");
      await contracts.record({ ...own, contractId: "cmother0000000000000000001", status: "accepted" });
      const theirs = await contracts.claim("cmother0000000000000000001");
      if (theirs === null) throw new Error("not claimed");
      await tasks().save(startContractTask(await tasks().getOrCreate(OTHER), theirs));

      expect(await evaluate(app)).toMatchObject({ proposal: null, options: [] });
    });

    it("still holds the spend back from another ship", async () => {
      world.addShip(OTHER);
      const app = await stuck();

      expect((await evaluate(app, OTHER)).options).toEqual([]);
    });
  });

  it("judges an accepted contract by what the game still owes", async () => {
    const app = await startApp();
    await seedOffer(100);
    const creditsPerHour = async () => (await evaluate(app)).options.find((o) => o.kind === "contract") as unknown as { creditsPerHour: number };
    const whole = (await creditsPerHour()).creditsPerHour;
    world.contract.terms.deliver[0].unitsFulfilled = 60; // the row still says 100: one trip is left, not three
    const left = (await creditsPerHour()).creditsPerHour;

    await pool.query("UPDATE contract SET units_required = 40");

    expect(left).toBeGreaterThan(whole);
    expect((await creditsPerHour()).creditsPerHour).toBe(left);
  });

  it("never buys again in a cycle whose purchase answer Live lost, a refused retry in between (#141)", async () => {
    const app = await startApp("live");
    await seedTask({ phase: "CONTRACT_PURCHASE" });
    world.lost.add("purchase");
    await until(app, () => sent("purchase").length === 1);
    world.lost.delete("purchase");
    world.refused.set("purchase", 400);
    await until(app, () => sent("purchase").length === 2);
    world.refused.delete("purchase");
    await arm(app);

    await press(app, await proposed(app)).expect(200);
    await until(app, async () => isIdle(await row()));
    await tick(app, 10);

    expect(sent("purchase")).toHaveLength(2);
  });

  describe("what moved after the press was judged is refused under the lock (c17)", () => {
    /** What the move left to finish once the held step goes on. */
    interface Moved {
      done?: Promise<unknown>;
    }
    /** A second ship's confirmed step, held at the game, keeps the press waiting after its judgement. */
    const judgedThen = async (move: (app: Express) => Promise<Moved>, seeded: () => Promise<unknown> = () => Promise.resolve()) => {
      world.addShip(OTHER);
      world.fieldType = "ASTEROID_FIELD";
      const app = await startApp();
      await press(app, await other(app, "mining", BELT), OTHER).expect(200);
      await seedTask();
      await seeded();
      const body = await other(app, "contract", CONTRACT);
      world.ship.nav.status = "DOCKED";
      const release = world.hold("orbit");
      const ticking = tick(app);
      // The pressed ship's row runs nothing, so the walk reaches the second ship.
      while (sent("orbit").length === 0) await new Promise((r) => setImmediate(r));
      const reads = () => stub.calls.filter((c) => c.url === "/copy/contracts").length;
      const before = reads();
      const pressing = refusal(app, body);
      while (reads() === before) await new Promise((r) => setImmediate(r));
      await new Promise((r) => setTimeout(r, 200));
      const { done } = await move(app);
      release();
      const result = await pressing;
      await done;
      await ticking;
      return result;
    };
    const statusIs = async (app: Express, status: string) => {
      while (((await request(app).get(`${BASE}/status`)).body as { status: string }).status !== status) await new Promise((r) => setImmediate(r));
    };
    const rowIs = async (done: (task: ShipTask) => boolean) => {
      while (!done(await row())) await new Promise((r) => setImmediate(r));
    };

    it.each<[string, (app: Express) => Promise<Moved>]>([
      [
        "paused",
        async (app) => {
          const pausing = post(app, "pause").then((r) => r);
          await statusIs(app, "paused");
          return { done: pausing };
        },
      ],
      [
        "disarmed",
        async (app) => {
          const aborting = post(app, "abort").then((r) => r);
          await statusIs(app, "aborted");
          return { done: aborting };
        },
      ],
      [
        "live",
        async (app) => {
          await arm(app, "live");
          return {};
        },
      ],
      [
        "manual",
        async (app) => {
          const taking = post(app, `ships/${SHIP}/manual`).then((r) => r);
          await rowIs((task) => task.manual);
          return { done: taking };
        },
      ],
      [
        "pinned",
        async (app) => {
          await post(app, `ships/${SHIP}/pin`, { kind: "scout" });
          return {};
        },
      ],
      [
        "outdated",
        async () => {
          await pool.query("UPDATE ship_task SET phase = 'CONTRACT_PURCHASE' WHERE ship_symbol = $1", [SHIP]);
          return {};
        },
      ],
    ])("%s", async (code, move) => {
      expect(await judgedThen(move)).toEqual(conflict(code));
      expect((await confirmations()).filter((c) => c.shipSymbol === SHIP)).toEqual([]);
    });

    it("outdated: an interrupted cycle ended meanwhile, by arming Live and Shadow again", async () => {
      // Confirmed and never registered: interrupted. Arming Live ends it, which raises the stamp and moves nothing else.
      const interrupted = () => withTransaction(pool, (client) => startConfirmedCycle(client, clock, SHIP, { actor: null, continued: false }));
      const result = await judgedThen(async (app) => {
        await arm(app, "live");
        await arm(app);
        return {};
      }, interrupted);

      expect(result).toEqual(conflict("outdated"));
    });

    it("outdated: a purchase was marked meanwhile", async () => {
      const result = await judgedThen(async () => {
        await pool.query("UPDATE ship_task SET cycle_id = 'c-1', bought_cycle = 'c-1' WHERE ship_symbol = $1", [SHIP]);
        return {};
      });

      expect(result).toEqual(conflict("outdated"));
    });
  });

  describe("other ticks and modes", () => {
    it("waits for a Live step still under way after the switch to shadow", async () => {
      const app = await startApp("live");
      await seedTask({ phase: "CONTRACT_PURCHASE" });
      const release = world.hold("purchase");
      const ticking = tick(app);
      while (sent("purchase").length === 0) await new Promise((r) => setImmediate(r));
      await arm(app);
      const body = await other(app, "contract", CONTRACT);
      let answered = false;
      const pressing = press(app, body).then((r) => {
        answered = true;
        return r;
      });
      while (stub.calls.filter((c) => c.url === "/copy/contracts").length < 2) await new Promise((r) => setImmediate(r));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(answered).toBe(false);
      release();
      await ticking;

      expect((await pressing).status).toBe(200);
      await until(app, async () => isIdle(await row()));
      expect(sent("purchase")).toHaveLength(1);
    });

    it("is dropped by a take that lands after it", async () => {
      const app = await startApp();
      await seedOffer();
      await press(app, await proposed(app)).expect(200);
      await post(app, `ships/${SHIP}/manual`).expect(200);
      await tick(app, 5);

      expect(posts()).toEqual([]);
      expect(await endings()).toEqual(["taken"]);
      expect((await contractRow()).status).toBe("accepted");
    });

    it("drives only the pressed ship", async () => {
      world.addShip(OTHER);
      world.fieldType = "ASTEROID_FIELD";
      const app = await startApp();
      await press(app, await other(app, "mining", BELT)).expect(200);
      await until(app, async () => isIdle(await row()));

      // The one other send is the finished cycle's report (meta#492).
      expect(posts().every((c) => c.url === "/earnings/cycles" || c.url.startsWith(`/ships/${SHIP}/`))).toBe(true);
      expect(await tasks().get(OTHER)).toBeNull();
    });
  });
});
