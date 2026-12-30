import { BELT, DEST, MARKET, Rig, SHIP, surveyOf, T0, type ShipTaskBody } from "../testSupport/pauseHarness";
import { ContractRepo } from "../contractRepo";
import type { ShipTask } from "../shipTaskRepo";

jest.mock("../gameClients", () => ({
  ...jest.requireActual<object>("../gameClients"),
  createGameClients: () => jest.requireActual<{ delegatingClients: () => unknown }>("../testSupport/pauseHarness").delegatingClients(),
}));

/**
 * meta#197: Pause lets the step under way finish and starts nothing new, and the per-ship read says which ships
 * are still moving. Real app, real Postgres, real routes; the game is a GameClients-level fake that counts every call.
 */
describe("pause finishes the step (meta#197)", () => {
  const rig = new Rig();
  beforeAll(() => rig.start());
  afterAll(() => rig.stop());
  beforeEach(() => rig.reset());
  afterEach(() => rig.close());

  const mining = (fields: Partial<ShipTask> = {}): Partial<ShipTask> => ({
    taskKind: "mining",
    phase: "TRAVEL_TO_ASTEROID",
    asteroidWaypoint: BELT,
    ...fields,
  });
  const past = (ms: number) => new Date(T0.getTime() + ms);

  it("T1: a flight in progress reads finishing, resolves on the next tick, then reads waiting and dispatches nothing", async () => {
    await rig.seed(mining());
    expect((await rig.arm()).status).toBe(200);
    await rig.tick(); // navigate
    expect(rig.game.count("navigate")).toBe(1);
    expect((await rig.one()).waitingUntil).not.toBeNull();

    expect((await rig.pause()).status).toBe(200);
    expect(await rig.pauseStates()).toEqual({ [SHIP]: "finishing" });

    rig.clock.advance(700_000); // past the arrival
    await rig.tick(); // the wait resolves: this tick's one action
    const resolved = await rig.one();
    expect(resolved.phase).toBe("SURVEY");
    expect(resolved.waitingUntil).toBeNull();
    expect(await rig.pauseStates()).toEqual({ [SHIP]: "waiting" });

    const before = rig.game.calls.filter((c) => c !== "getShips").length;
    await rig.tick(5);
    expect(rig.game.calls.filter((c) => c !== "getShips").length).toBe(before); // nothing but the tick's fleet read (meta#198)
    expect(rig.game.count("survey")).toBe(0);
  });

  it("T2: an extraction cooldown reads finishing, then waiting, with no second extract", async () => {
    await rig.seed(mining({ phase: "EXTRACT", survey: surveyOf() }));
    rig.game.ship.nav = { ...rig.game.ship.nav, waypointSymbol: BELT };
    await rig.arm();
    await rig.tick(); // extractWithSurvey, cooldown set
    expect(rig.game.count("extractWithSurvey")).toBe(1);
    await rig.pause();
    expect(await rig.pauseStates()).toEqual({ [SHIP]: "finishing" });

    rig.clock.advance(120_000);
    await rig.tick(); // wait cleared, same phase
    expect((await rig.one()).waitingUntil).toBeNull();
    expect(await rig.pauseStates()).toEqual({ [SHIP]: "waiting" });
    await rig.tick(5);
    expect(rig.game.count("extractWithSurvey")).toBe(1);
  });

  it.each<[string, Partial<ShipTask>, string]>([
    ["contract travel", { taskKind: "contract", phase: "CONTRACT_TRAVEL_TO_MARKET", contractId: "C-1", asteroidWaypoint: null }, "CONTRACT_PURCHASE"],
    ["scout travel", { taskKind: "scout", phase: "SCOUT_TRAVEL", asteroidWaypoint: MARKET }, "SCOUT_REFRESH"],
  ])("T3: %s reads finishing, then waiting, and nothing is dispatched", async (_name, fields, next) => {
    await new ContractRepo(rig.pool, rig.clock).record({
      contractId: "C-1",
      tradeSymbol: "IRON_ORE",
      destinationWaypoint: DEST,
      unitsRequired: 2,
      totalPayment: 20_000,
      status: "assigned",
      expectedProfit: 5_000,
      cycleHours: 1,
      travelDistance: 10,
      procurementMarket: MARKET, operatorAccepted: false,
    });
    await rig.seed({ ...fields, waitingUntil: past(600_000) });
    await rig.arm();
    await rig.pause();
    expect(await rig.pauseStates()).toEqual({ [SHIP]: "finishing" });

    rig.clock.advance(700_000);
    await rig.tick();
    expect((await rig.one()).phase).toBe(next);
    expect(await rig.pauseStates()).toEqual({ [SHIP]: "waiting" });
    await rig.tick(5);
    expect(rig.game.dispatches()).toEqual([]);
  });

  describe("T4: Pause answers once the tick in flight has finished", () => {
    /** Starts a tick that holds on `method`, pauses, and shows the answer is withheld until the call is released. */
    const pauseDuringHeldCall = async (method: string) => {
      const release = rig.game.hold(method);
      const tick = rig.tick();
      await rig.game.entering(method);

      let answered = false;
      const answer = rig.pause().then((r) => {
        answered = true;
        return r;
      });
      // The status is persisted as paused while the answer waits; only the HTTP answer is held.
      await rig.untilStatus("paused");
      // The lifecycle has persisted the pause (its event is logged), and a further round trip has been answered while
      // the pause request is not: that request is held by the tick in flight, not slow.
      await rig.untilEvent("paused");
      await rig.untilStatus("paused");
      expect(answered).toBe(false);

      release();
      await tick;
      expect((await answer).status).toBe(200);
      expect(answered).toBe(true);
    };

    it("a navigate: the result is saved, and the read right after the answer says finishing", async () => {
      await rig.seed(mining());
      await rig.arm();
      await pauseDuringHeldCall("navigate");
      const read = await rig.one();
      expect(read.waitingUntil).not.toBeNull(); // persisted, not discarded
      expect(read.pauseState).toBe("finishing");
      expect(await rig.pauseStates()).toEqual({ [SHIP]: "finishing" });
      const calls = rig.game.dispatches().length;
      await rig.tick(3); // the wait has not elapsed: nothing more
      expect(rig.game.dispatches().length).toBe(calls);
    });

    it("a sale: the result is saved, and the read right after the answer says waiting", async () => {
      rig.game.ship.nav = { ...rig.game.ship.nav, waypointSymbol: MARKET, status: "DOCKED" };
      rig.game.ship.cargo = { units: 5, capacity: 10, inventory: [{ symbol: "IRON_ORE", units: 5 }] };
      await rig.seed(mining({ phase: "SELL", marketWaypoint: MARKET, tradeSymbol: "IRON_ORE", asteroidWaypoint: MARKET }));
      await rig.arm();
      await pauseDuringHeldCall("sell");
      const read = await rig.one();
      expect(read.cycleRevenue).toBe(15); // the sale's result landed
      expect(read.pauseState).toBe("waiting");
      const calls = rig.game.dispatches().length;
      await rig.tick(3);
      expect(rig.game.dispatches().length).toBe(calls);
    });

    it("abort takes effect while a pause is held by the tick in flight", async () => {
      await rig.seed(mining());
      await rig.arm();
      const release = rig.game.hold("navigate");
      const tick = rig.tick();
      await rig.game.entering("navigate");
      const pause = rig.pause().then((r) => r);
      await rig.untilEvent("paused"); // the pause is persisted; its answer waits for the tick
      const abort = rig.abort().then((r) => r);
      // Were the pause waiting inside the lifecycle queue, abort would sit behind it and the status would stay paused.
      await rig.untilStatus("aborted");
      release();
      await tick;
      expect([(await pause).status, (await abort).status]).toEqual([200, 200]);
    });

    it("a pause landing while the tick reads the fleet starts no new step", async () => {
      await rig.seed(mining({ phase: "SURVEY" })); // no wait recorded: the next step would be a survey
      await rig.arm();
      const release = rig.game.hold("getShips");
      const tick = rig.tick();
      await rig.game.entering("getShips");
      const pause = rig.pause().then((r) => r);
      await rig.untilEvent("paused");
      release();
      await tick;
      expect((await pause).status).toBe(200);
      expect(rig.game.dispatches()).toEqual([]);
      expect(await rig.pauseStates()).toEqual({ [SHIP]: "waiting" });
    });
  });

  it("T5: Resume continues the same row and the read is null again", async () => {
    await rig.seed(mining());
    await rig.arm();
    await rig.tick(); // navigate
    rig.game.ship.nav = { ...rig.game.ship.nav, waypointSymbol: BELT };
    await rig.pause();
    rig.clock.advance(700_000);
    await rig.tick(); // wait resolves: SURVEY
    expect((await rig.pauseStates())[SHIP]).toBe("waiting");

    expect((await rig.replan()).status).toBe(200); // requested while paused: it stays pending
    rig.clock.advance(400_000); // past the replan interval
    const row = await rig.one();
    expect((await rig.arm()).status).toBe(200);
    await rig.tick();

    // The replan really ran on that tick, and found nothing idle to touch.
    const replans = await rig.events("replan_executed");
    expect(replans).toHaveLength(1);
    expect(replans[0].detail.shipsConsidered).toBe(0);
    expect(await rig.events("planner_assignment")).toHaveLength(0);

    const after = await rig.one();
    expect(after).toMatchObject({ taskKind: row.taskKind, asteroidWaypoint: row.asteroidWaypoint, tradeSymbol: row.tradeSymbol });
    expect(rig.game.count("survey")).toBe(1); // the next step was dispatched
    expect(after.phase).toBe("SURVEY"); // survey sets the cooldown wait, same phase until it resolves
    expect(after.waitingUntil).not.toBeNull();
    expect(after.pauseState).toBeNull();
  });

  it("T7: the read says finishing exactly when a paused tick takes a step, before or after the wait elapses", async () => {
    const rows: [string, () => Promise<void>, "shadow" | "live"][] = [
      ["idle", () => Promise.resolve(), "live"],
      ["future wait", () => rig.seed(mining({ waitingUntil: past(600_000) })), "live"],
      ["elapsed wait", () => rig.seed(mining({ waitingUntil: past(-1000) })), "live"],
      ["no wait", () => rig.seed(mining()), "live"],
      [
        "manual with wait",
        async () => {
          await rig.seed(mining({ waitingUntil: past(600_000) }));
          await rig.seedManual();
        },
        "live",
      ],
      ["other ship with wait", () => rig.seed(mining({ waitingUntil: past(600_000) }), "OTHER-7"), "live"],
      ["paused shadow with wait", () => rig.seed(mining({ waitingUntil: past(600_000) })), "shadow"],
    ];
    for (const [name, seed, mode] of rows) {
      await rig.close(); // the previous app holds the dispatch lock
      await rig.reset();
      await seed();
      await rig.arm(mode);
      await rig.pause();
      const states = await rig.pauseStates();
      const state: ShipTaskBody["pauseState"] = states[SHIP] ?? null;
      // meta#198: no per-ship read is left to count, so "took a step" is "changed the phase or wait of a seeded row" (a
      // resolved wait is saved; a row the tick creates for a ship with none is not a step).
      // A manual row and the row of a ship not in the fleet are left out: the live tick drops their task (meta#372),
      // which is no step.
      const stepped = async () => new Map((await rig.list()).filter((r) => !r.manual && r.shipSymbol === SHIP).map((r) => [r.shipSymbol, `${r.phase} ${String(r.waitingUntil)}`]));
      const seeded = await stepped();
      await rig.tick();
      const firstTickDispatched = rig.game.dispatches().length;
      rig.clock.advance(700_000); // past every seeded wait
      await rig.tick();
      const after = await stepped();
      const tookStep = [...seeded].some(([ship, was]) => after.get(ship) !== was);
      expect({ name, tookStep }).toEqual({ name, tookStep: state === "finishing" });
      if (name === "future wait") expect(firstTickDispatched).toBe(0); // the wait had not elapsed: no step
      if (name === "other ship with wait") {
        // The leftover row is dropped whole (meta#372): its wait is never resolved and nothing is dispatched.
        expect(rig.game.dispatches()).toEqual([]);
        expect(await rig.events("mining_wait_resolved")).toEqual([]);
        expect(await rig.events("gone_ship_task_dropped")).toHaveLength(1);
      }
    }
  });

  describe("a wait that has not elapsed costs no step (meta#312; meta#198: no per-ship read at all)", () => {
    it.each<["armed" | "paused"]>([["armed"], ["paused"]])("%s: ticks before the wait elapses read nothing and leave the row alone", async (mode) => {
      await rig.seed(mining({ waitingUntil: past(600_000) }));
      // Nor does the rule that asks for a contract read anything (meta#511).
      await rig.pool.query("UPDATE knob SET value = 0 WHERE name = 'contract.taskWeight'");
      await rig.arm();
      if (mode === "paused") await rig.pause();
      const before = await rig.one();
      await rig.tick(3);
      expect(rig.game.calls).toEqual(["getShips", "getShips", "getShips"]); // the fleet read, one per tick, nothing else
      expect(await rig.one()).toEqual(before);
    });

    it.each<["armed" | "paused"]>([["armed"], ["paused"]])("%s: once the wait has elapsed the tick's one fleet read serves the step and the wait resolves", async (mode) => {
      await rig.seed(mining({ waitingUntil: past(600_000) }));
      await rig.arm();
      if (mode === "paused") await rig.pause();
      rig.clock.advance(600_000); // exactly the deadline: elapsed, same operator as the FSM
      await rig.tick();
      expect(rig.game.count("getShips")).toBe(1);
      expect(rig.game.count("getShip")).toBe(0);
      const resolved = await rig.one();
      expect(resolved.waitingUntil).toBeNull();
      expect(resolved.phase).toBe("SURVEY");
    });

    it("a rejecting getShip is not called during the wait, so no mining_tick_error is logged", async () => {
      const spy = jest.spyOn(rig.game.clients, "getShip").mockRejectedValue(new Error("game down"));
      await rig.seed(mining({ waitingUntil: past(600_000) }));
      await rig.arm();
      await rig.tick(3);
      expect(spy).not.toHaveBeenCalled();
      expect(await rig.events("mining_tick_error")).toEqual([]);
    });
  });
});
