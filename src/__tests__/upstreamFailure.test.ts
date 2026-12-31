import { ConfirmedCycles } from "../confirmedCycles";
import type { Pool } from "pg";
import { AutopilotState } from "../autopilotState";
import { ContractRepo } from "../contractRepo";
import { createPool, migrate } from "../db";
import { EventLog } from "../eventLog";
import type { ShipSnapshot, UpstreamFailureKind } from "../gameClients";
import { classifyUpstreamStatus, createGameClients, UpstreamCallError, type UnlabelledClients } from "../gameClients";
import { KnobRepo } from "../knobs";
import { MarketIntelRepo } from "../marketIntelRepo";
import { ObservationRepo } from "../observations";
import { Planner } from "../planner";
import { FleetScheduler, UNRELATED_FAILURE_RETRY_MULTIPLIER } from "../scheduler";
import type { ShipTask } from "../shipTaskRepo";
import { ShipTaskRepo } from "../shipTaskRepo";
import { FakeClock } from "../testSupport/fakeClock";
import { fakeGameClients, type FakeClients } from "../testSupport/fakeGameClients";
import { resetDatabase } from "../testSupport/resetDatabase";
import { databaseUrl } from "../testSupport/databaseUrl";
import { startStub, type Stub } from "../testSupport/stubServers";

/**
 * Upstream failures are classified once, at the call, and the scheduler
 * branches on the verdict.
 *
 * The behaviour under test is the one auth-design decision 19 warns about: an
 * upstream failure that has nothing to do with where the ship was sent used to
 * spend the target's retry budget anyway, so a fleet-service outage or a
 * rejected M2M token abandoned every task in the fleet and re-planned them onto
 * targets that were never the problem.
 *
 * Driven by constructing `FleetScheduler` directly rather than through the HTTP
 * loop: what matters here is which failure reaches `handleTickFailure`, and
 * three stub servers in between only make that harder to say precisely.
 */

const SHIP = "MINING-1";
const CONTRACT = "CONTRACT-1";
const NOW = new Date("2026-01-01T00:00:00Z");

describe("classifyUpstreamStatus", () => {
  const cases: [number, string, UpstreamFailureKind][] = [
    [401, '{"error":{"message":"a bearer token is required"}}', "credentials"], // our M2M token never arrived
    [401, '{"error":{"message":"invalid or expired session"}}', "credentials"], // ...or auth-service rejected it
    [403, '{"error":{"message":"this action requires a scope this session does not carry"}}', "credentials"], // ...or it lacks the scope
    // The gateway's injected agent token, rejected by the game itself
    // (`game-token-rejected` in meta's gateway fixtures). Still a credential,
    // still auth-service's to fix; the status says so without any sentence.
    [401, '{"error":{"message":"Token reset_date does not match the server. Expected: 2026-09-06, Actual: 2026-08-16","code":401}}', "credentials"],
    [401, "", "credentials"], // no body to read; a 401 is a credential problem whoever wrote it
    // The game's own 403, relayed unchanged by agent-service: the credential
    // was fine, the ship is not ours. The production message, byte for byte.
    [403, "Agent does not own or cannot access ship RADOMSKY-TEST-1.", "denied"],
    [403, '{"error":{"message":"Agent does not own or cannot access ship RADOMSKY-TEST-1.","code":4225}}', "denied"], // the same through fleet-service's envelope
    [403, "", "denied"], // no scope sentence, so not the family's 403
    // The family's two 401 sentences do not make a 403 the family's: its only
    // 403 is the scope refusal (meta token-introspection.md), so anything else
    // with that status was relayed from the game.
    [403, '{"error":{"message":"invalid or expired session"}}', "denied"],
    [403, '{"error":{"message":"a bearer token is required"}}', "denied"],
    [503, '{"error":{"message":"SpaceTraders credential not configured"}}', "credentials"],
    [503, '{"error":{"message":"auth-service unavailable: cannot obtain a SpaceTraders credential"}}', "unavailable"],
    // Every migrated upstream's answer while auth-service cannot verify our
    // M2M token (decision 21). An outage of the center, not a bad credential.
    [503, '{"error":{"message":"the authentication service could not process this request"}}', "unavailable"],
    [502, "", "unavailable"],
    [504, "", "unavailable"],
    [429, "", "unavailable"], // the gateway's token bucket, not a refusal
    [408, "", "unavailable"], // a proxy talking about the connection, not the game
    [425, "", "unavailable"],
    [400, '{"error":{"message":"Ship is not currently docked."}}', "rejected"],
    [409, "", "rejected"], // cooldown
    [422, "", "rejected"],
    [400, '{"error":{"message":"bad request","fields":{"units":["required"]}}}', "malformed"],
    [404, "", "malformed"], // we named a ship or waypoint that does not exist
    [405, "", "malformed"],
    [400, "not json at all", "rejected"], // no envelope to read; fall back to the status
  ];

  it.each(cases)("%i %s -> %s", (status, body, expected) => {
    expect(classifyUpstreamStatus(status, body)).toBe(expected);
  });

  it("does not send an operator to auth-service for a ship symbol the game no longer knows", () => {
    // The production event that prompted this: a universe reset left
    // `SHIP_SYMBOL` pointing at a ship the agent no longer owns, agent-service
    // relayed SpaceTraders' 403 unchanged, and every tick was logged as
    // `failureKind=credentials` — the verdict that means "look at
    // auth-service". Nothing about the credential was wrong.
    const production =
      "GET http://localhost:80/api/agent/v1/ships/RADOMSKY-TEST-1: 403 Agent does not own or cannot access ship RADOMSKY-TEST-1.";
    expect(classifyUpstreamStatus(403, production.slice(production.indexOf("403 ") + 4))).toBe("denied");
  });

  it("keeps the two 503s apart on the only signal the gateway gives", () => {
    // st-gateway answers 503 both for "no agent token yet" and for
    // "auth-service is down", and says which only in the message. One needs an
    // operator; the other fixes itself. Collapsing them was how a missing
    // credential looked like a transient outage for as long as it lasted.
    expect(classifyUpstreamStatus(503, "SpaceTraders credential not configured")).toBe("credentials");
    expect(classifyUpstreamStatus(503, "auth-service unavailable")).toBe("unavailable");
  });
});

describe("the scheduler branches on the verdict, not the status code", () => {
  let pool: Pool;
  let clock: FakeClock;
  let scheduler: FleetScheduler | null = null;

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await resetDatabase(pool);
    clock = new FakeClock(NOW);
    scheduler = null;
  });

  afterEach(async () => {
    // Releases the dispatch lock's pooled connection; without it `pool.end()`
    // in afterAll waits forever.
    await scheduler?.stop();
  });

  const ship = (inventory: { symbol: string; units: number }[] = [], waypointSymbol = "X1-MARKET"): ShipSnapshot => ({
    symbol: SHIP,
    nav: { systemSymbol: "X1", waypointSymbol, status: "DOCKED", route: { arrival: NOW.toISOString() } },
    cooldown: { expiration: null },
    fuel: { current: 100, capacity: 100 },
    cargo: { units: inventory.reduce((n, i) => n + i.units, 0), capacity: 10, inventory },
  });

  /**
   * A ship already working a mining target, so a tick goes straight to the FSM
   * and the very first upstream call it makes is the one that fails.
   */
  const seedTask = async (tasks: ShipTaskRepo, overrides: Partial<ShipTask> = {}): Promise<void> => {
    const base = await tasks.getOrCreate(SHIP);
    await tasks.save({ ...base, taskKind: "mining", phase: "TRAVEL_TO_ASTEROID", asteroidWaypoint: "X1-BELT", ...overrides });
  };

  /**
   * Every dispatch fails; only the fleet read (`getShips`, meta#198) answers. `err` is either the one
   * failure to throw every time, or a function of the tick number for the cases
   * about a run of failures changing character.
   *
   * Every call and not just `orbit`, because these cases cover several task
   * kinds at several phases and each reaches for a different method — a
   * contract at CONTRACT_DELIVER never orbits, so an orbit-only stub let it
   * succeed and made the test about something else entirely.
   */
  const arrange = (err: unknown, override?: UnlabelledClients, hold: { symbol: string; units: number }[] = [], at?: string) => {
    let n = 0;
    const nextError = () => (typeof err === "function" ? (err as (tick: number) => unknown)(n++) : err);
    const clients =
      override ??
      (new Proxy({} as FakeClients, {
        get: (_target, prop: string, self: FakeClients) =>
          prop === "forWork" // the labelled client is this same failing one, or an action would fail for the wrong reason
            ? () => self
            : prop === "getShips"
            ? () => Promise.resolve([ship(hold, at)])
            // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the rejection reason is the test input (deliberately not always an Error)
            : () => Promise.reject(nextError()),
      }));
    const tasks = new ShipTaskRepo(pool, clock);
    const events = new EventLog(pool, clock);
    const knobs = new KnobRepo(pool);
    const contracts = new ContractRepo(pool, clock);
    const marketIntel = new MarketIntelRepo(pool, clock);
    const observations = new ObservationRepo(pool, clock);
    const state = new AutopilotState();
    state.arm();
    const s = new FleetScheduler({ confirmed: new ConfirmedCycles(),
      state,
      tasks,
      events,
      clients,
      clock,
      planner: new Planner(clients, knobs, observations, contracts, marketIntel, new ShipTaskRepo(pool, clock)),
      knobs,
      contracts,
      marketIntel,
      observations,
      pool,
      // Long enough never to fire on its own; every tick here is forced.
      intervalMs: 100_000,
      replanIntervalMs: 100_000,
    });
    scheduler = s;
    s.start();
    return { tasks, contracts, events, knobs, scheduler: s };
  };

  const tick = async (s: FleetScheduler, times: number): Promise<void> => {
    for (let t = 0; t < times; t++) await s.forceTick();
  };

  const eventTypes = async (events: EventLog): Promise<string[]> => (await events.list(200)).map((e) => e.type);
  const detailsOf = async (events: EventLog, type: string): Promise<Record<string, unknown>[]> =>
    (await events.list(200)).filter((e) => e.type === type).map((e) => e.detail);

  it("an unreachable upstream does not spend the target's retry budget", async () => {
    // fleet-service is down. Nothing about X1-BELT is wrong, and no
    // reassignment reaches a service that is not answering.
    const { tasks, events, scheduler: s } = arrange(new UpstreamCallError("fleet-service: connect ECONNREFUSED", "unavailable"));
    await seedTask(tasks);

    await tick(s, 10); // well past mine.failureRetryLimit (3)

    const task = await tasks.get(SHIP);
    expect(task?.asteroidWaypoint).toBe("X1-BELT"); // still working the same target
    expect(await eventTypes(events)).not.toContain("mining_task_failed");
    // It still counts - that is what lets the consecutive-failures alarm name
    // this ship - but on its own counter, against a budget a hundred times
    // longer. The target's own budget is untouched.
    expect(task?.unrelatedFailureCount).toBe(10);
    expect(task?.failureCount).toBe(0);
    const errors = await detailsOf(events, "mining_tick_error");
    expect(errors.length).toBeGreaterThanOrEqual(10);
    expect(errors[0].failureKind).toBe("unavailable");
  });

  it("...but does eventually spend a much longer one, so nothing is pinned forever", async () => {
    // navigation-service serves a deterministic 500 for a corrupt cached
    // market until an operator clears it. With no exit at all, a scout
    // assigned there would retry that one waypoint for the rest of the run
    // with no cargo at stake and nothing to show for it.
    const { tasks, events, knobs, scheduler: s } = arrange(new UpstreamCallError("nav: 500 corrupt cached data", "unavailable"));
    await knobs.set("mine.failureRetryLimit", 1);
    await seedTask(tasks);

    const budget = UNRELATED_FAILURE_RETRY_MULTIPLIER; // x a retry limit of 1
    await tick(s, budget - 1);
    expect((await tasks.get(SHIP))?.asteroidWaypoint).toBe("X1-BELT"); // still hanging on

    await tick(s, 1);
    expect(await eventTypes(events)).toContain("mining_task_failed");
    expect((await tasks.get(SHIP))?.asteroidWaypoint).toBeNull();
  }, 30_000);

  it("a game 403 relayed on a dispatch spends the unrelated budget, under its own name", async () => {
    // Models the game refusing access part-way through a task: getShip
    // answered, then a fleet action came back with SpaceTraders' 403. That is
    // not what a stale ship symbol produces (its getShip fails first; see the
    // next case), but the verdict reaching handleTickFailure must still be
    // plumbing, not target. Re-planning onto another target cannot help: the
    // ship itself is out of reach. Spending the target's budget would abandon and re-plan every
    // target in turn, each one failing identically, which is the storm this
    // taxonomy exists to prevent - only with a verdict that named the wrong
    // culprit for as long as it lasted.
    const { tasks, events, scheduler: s } = arrange(
      new UpstreamCallError(
        "GET http://localhost:80/api/agent/v1/ships/RADOMSKY-TEST-1: 403 Agent does not own or cannot access ship RADOMSKY-TEST-1.",
        "denied"
      )
    );
    await seedTask(tasks);

    // One short of REPEATED_DENIED_THRESHOLD: the fifth denial takes the ship out of autopilot (meta#137).
    await tick(s, 4);

    const task = await tasks.get(SHIP);
    expect(task?.asteroidWaypoint).toBe("X1-BELT");
    expect(task?.failureCount).toBe(0);
    expect(task?.unrelatedFailureCount).toBe(4);
    expect(await eventTypes(events)).not.toContain("mining_task_failed");
    expect((await detailsOf(events, "mining_tick_error"))[0].failureKind).toBe("denied");
  });

  describe("a ship symbol left stale by a universe reset", () => {
    // The production case, end to end: the agent's ships are out of reach (a
    // universe reset), so the very first call of every tick, the fleet read
    // (meta#198: `getShips`), gets SpaceTraders' 403 relayed by agent-service as plain text. That
    // failure is pre-FSM: it reaches the loop's error handler, not
    // handleTickFailure, so no budget is spent and the loop keeps ticking and
    // logging. Only the label was wrong, and only the label changes here.
    const PRODUCTION_403 = "Agent does not own or cannot access ship RADOMSKY-TEST-1.";
    let agentService: Stub | null = null;
    afterEach(async () => {
      await agentService?.close();
      agentService = null;
    });

    it("logs every tick as mining_tick_error with failureKind=denied, and spends nothing", async () => {
      agentService = await startStub(() => ({ status: 403, body: PRODUCTION_403 }));
      const clients = createGameClients({
        navigationServiceUrl: agentService.url,
        marketServiceUrl: agentService.url,
        agentServiceUrl: agentService.url,
        fleetServiceUrl: agentService.url,
        authTokenSource: { getToken: () => Promise.resolve("machine-token") },
      });
      const { tasks, events, scheduler: s } = arrange(new Error("unused: clients are real"), clients);
      await seedTask(tasks);

      await tick(s, 5);

      expect(agentService.calls.map((c) => c.url)).toEqual(Array(5).fill("/copy/ships"));
      const errors = await detailsOf(events, "mining_tick_error");
      expect(errors).toHaveLength(5);
      for (const e of errors) {
        expect(e.failureKind).toBe("denied");
        expect(e.request).toBe("GET /copy/ships: 403"); // the game's sentence is in the container log only (#45)
      }
      const task = await tasks.get(SHIP);
      expect(task?.asteroidWaypoint).toBe("X1-BELT");
      expect(task?.failureCount).toBe(0);
      expect(task?.unrelatedFailureCount).toBe(0);
      expect(await eventTypes(events)).not.toContain("mining_task_failed");
    });
  });

  it("a rejected credential is treated the same way, and says so", async () => {
    const { tasks, events, scheduler: s } = arrange(new UpstreamCallError("fleet-service: 401 unauthorized", "credentials"));
    await seedTask(tasks);

    await tick(s, 10);

    expect((await tasks.get(SHIP))?.asteroidWaypoint).toBe("X1-BELT");
    expect(await eventTypes(events)).not.toContain("mining_task_failed");
    expect((await detailsOf(events, "mining_tick_error"))[0].failureKind).toBe("credentials");
  });

  it("the game refusing the action spends the target's budget, and abandons it at the limit", async () => {
    // The pre-existing policy, unchanged: this is the failure the retry limit
    // was designed for, and the clearest evidence about the target.
    const { tasks, events, scheduler: s } = arrange(
      new UpstreamCallError("POST /ships/MINING-1/orbit: 400 Ship is in transit.", "rejected")
    );
    await seedTask(tasks);

    await tick(s, 2); // retry limit is 3
    expect((await tasks.get(SHIP))?.failureCount).toBe(2);
    expect(await eventTypes(events)).not.toContain("mining_task_failed");

    await tick(s, 1);
    expect(await eventTypes(events)).toContain("mining_task_failed");
    expect((await tasks.get(SHIP))?.asteroidWaypoint).toBeNull(); // reassigned on the next tick
    expect((await detailsOf(events, "mining_task_failed"))[0].failureKind).toBe("rejected");
  });

  it("a malformed request spends the same budget as a refusal, not a shorter one", async () => {
    // Tempting to reassign immediately, since an identical request fails
    // identically forever. But fleet-service and agent-service answer 404 for
    // any unrouted path, so a rolling deploy produces one, and it is
    // indistinguishable from a permanently wrong request at every layer.
    // Zero retries would abandon the whole fleet on a single bad tick - the
    // failure this taxonomy exists to prevent, reached a different way.
    const { tasks, events, scheduler: s } = arrange(new UpstreamCallError("POST /ships/MINING-1/orbit: 404 not found", "malformed"));
    await seedTask(tasks);

    await tick(s, 1);
    expect(await eventTypes(events)).not.toContain("mining_task_failed");
    expect((await tasks.get(SHIP))?.asteroidWaypoint).toBe("X1-BELT");

    await tick(s, 2);
    expect(await eventTypes(events)).toContain("mining_task_failed");
    expect((await detailsOf(events, "mining_task_failed"))[0].failureKind).toBe("malformed");
  });

  it("an outage does not eat into the budget the next real refusal needs", async () => {
    // The whole reason there are two counters. One number spent against two
    // budgets abandons the target on the *first* refusal after an outage, which
    // is exactly the shape of a recovery: the ship comes back to a game state
    // that has moved on, and fleet-service's first answer is "ship is in
    // transit". After a long enough outage every ship in the fleet would
    // abandon its target on the same tick - the storm this all exists to stop.
    const outage = new UpstreamCallError("fleet-service: connect ECONNREFUSED", "unavailable");
    const refusal = new UpstreamCallError("POST /ships/MINING-1/orbit: 400 Ship is in transit.", "rejected");
    const { tasks, events, scheduler: s } = arrange((t: number) => (t < 5 ? outage : refusal));
    await seedTask(tasks);

    await tick(s, 5 + 2); // five ticks of outage, then two refusals, limit 3
    expect(await eventTypes(events)).not.toContain("mining_task_failed");
    expect((await tasks.get(SHIP))?.failureCount).toBe(2); // the outage cost the target nothing

    await tick(s, 1);
    expect(await eventTypes(events)).toContain("mining_task_failed");
  });

  it("a failed tick does not look like progress to the ship-idle check", async () => {
    // `ship_idle` measures from `updated_at`, so stamping it on every failed
    // tick hid the longest stuck state the service can enter behind the one
    // check whose job is to notice it.
    const { tasks, scheduler: s } = arrange(new UpstreamCallError("fleet-service: connect ECONNREFUSED", "unavailable"));
    await seedTask(tasks);
    const beforeTask = await tasks.get(SHIP);
    if (beforeTask === null) throw new Error("expected the seeded task");
    const before = beforeTask.updatedAt;

    clock.advance(20 * 60_000);
    await tick(s, 3);

    const after = await tasks.get(SHIP);
    expect(after?.updatedAt).toEqual(before); // twenty minutes of failing is not an update
    expect(after?.unrelatedFailureCount).toBe(3); // ...but the counters still moved
  });

  it("cargo in the hold still outranks every verdict", async () => {
    // Abandoning a target mid-cycle strands whatever is already aboard, with
    // no code path back to selling it - true whoever's fault the failure was.
    const { tasks, events, scheduler: s } = arrange(new UpstreamCallError("POST /ships/MINING-1/orbit: 404 not found", "malformed"));
    await seedTask(tasks, { tradeSymbol: "IRON_ORE" });

    await tick(s, 6);

    expect(await eventTypes(events)).not.toContain("mining_task_failed");
    expect((await tasks.get(SHIP))?.asteroidWaypoint).toBe("X1-BELT");
  });

  /** A real contract row, so the tick reaches the contract FSM rather than throwing on a missing one. */
  const seedContract = async (contracts: ContractRepo) =>
    contracts.record({
      contractId: CONTRACT,
      tradeSymbol: "IRON_ORE",
      destinationWaypoint: "X1-DEST",
      unitsRequired: 10,
      totalPayment: 20_000,
      status: "assigned",
      expectedProfit: 15_000,
      cycleHours: 1,
      travelDistance: 30,
      procurementMarket: "X1-MARKET", operatorAccepted: false,
    });

  it.each(["CONTRACT_TRAVEL_TO_DESTINATION", "CONTRACT_DELIVER", "CONTRACT_FULFILL"] as const)(
    "keeps retrying a contract task at %s, where a purchase has already completed",
    async (phase) => {
      // Every phase from the purchase onward, not just the first. A contract's
      // tradeSymbol is set at assignment time (meta#27), so the phase is the
      // only thing that says goods are aboard - and dropping one from that list
      // strands whatever was bought, with no path back to delivering it.
      // The good actually aboard: at CONTRACT_DELIVER an empty hold is a
      // legitimate redirect back to the market, not a failure, so without this
      // the test would be about that path instead.
      const { tasks, contracts, events, scheduler: s } = arrange(
        new UpstreamCallError("POST /ships/MINING-1/deliver: 400 Ship is in transit.", "rejected"),
        undefined,
        [{ symbol: "IRON_ORE", units: 10 }],
        phase === "CONTRACT_DELIVER" ? "X1-DEST" : undefined // a deliver is only tried at the delivery point (meta#457)
      );
      await seedContract(contracts);
      await seedTask(tasks, { taskKind: "contract", phase, contractId: CONTRACT, tradeSymbol: "IRON_ORE" });

      await tick(s, 6); // twice the retry limit

      expect(await eventTypes(events)).not.toContain("mining_task_failed");
      const task = await tasks.get(SHIP);
      expect(task?.phase).toBe(phase);
      // Counted every time: without this the assertions above are satisfied by
      // a tick that did nothing at all.
      expect(task?.failureCount).toBe(6);
      expect((await detailsOf(events, "mining_tick_error"))[0].failureKind).toBe("rejected");
    }
  );

  it("gives up on a contract task that has not bought anything yet", async () => {
    // The other side of the same rule: before a purchase there is nothing to
    // strand, so the target is abandoned and the contract released (meta#27).
    const { tasks, contracts, events, scheduler: s } = arrange(
      new UpstreamCallError("POST /ships/MINING-1/orbit: 400 Ship is in transit.", "rejected")
    );
    await seedContract(contracts);
    await seedTask(tasks, { taskKind: "contract", phase: "CONTRACT_PURCHASE", contractId: CONTRACT, tradeSymbol: "IRON_ORE" });

    await tick(s, 3);

    expect(await eventTypes(events)).toContain("mining_task_failed");
    expect((await tasks.get(SHIP))?.contractId).toBeNull();
  });

  it("a scout is never held back by cargo it cannot hold", async () => {
    // The scheduler used to apply mining's rule - tradeSymbol !== null - to
    // every non-contract task. That gave the right answer for a scout only
    // because nothing sets that column on one; a row that carried it would have
    // been retried on the same target forever, on the strength of cargo a scout
    // cannot have. Each kind answers for itself now (meta#75 B7).
    const { tasks, events, scheduler: s } = arrange(
      new UpstreamCallError("POST /ships/MINING-1/orbit: 400 Ship is in transit.", "rejected")
    );
    await seedTask(tasks, { taskKind: "scout", phase: "SCOUT_TRAVEL", tradeSymbol: "IRON_ORE" });

    await tick(s, 3); // the retry limit

    expect(await eventTypes(events)).toContain("mining_task_failed");
    expect((await tasks.get(SHIP))?.asteroidWaypoint).toBeNull();
  });

  it("our own code throwing is `internal`, and stays on the target's budget", async () => {
    // A foreign phase, or a contract row that vanished. FSMs are DB-free, so
    // there is no transient third case to protect, and the foreign-phase throw
    // was written expecting exactly this treatment.
    const { tasks, events, scheduler: s } = arrange(new Error("advanceMiningTask called on a SCOUT_ phase"));
    await seedTask(tasks);

    await tick(s, 2);
    expect((await tasks.get(SHIP))?.failureCount).toBe(2);

    await tick(s, 1);
    expect(await eventTypes(events)).toContain("mining_task_failed");
    expect((await detailsOf(events, "mining_task_failed"))[0].failureKind).toBe("internal");
  });

  it("a failure before the FSM runs carries a verdict too", async () => {
    // The fleet read (`getShips`, meta#198) and the planner fail through the loop's error handler, not
    // through handleTickFailure, and during an outage those are most of the
    // failures there are. A digest filtering on failureKind saw none of them.
    const clients = fakeGameClients({
      getShips: () => Promise.reject(new UpstreamCallError("agent-service: connect ETIMEDOUT", "unavailable")),
    });
    const { tasks, events, scheduler: s } = arrange(new Error("unused"), clients);
    await seedTask(tasks);

    await tick(s, 1);

    const errors = await detailsOf(events, "mining_tick_error");
    expect(errors).toHaveLength(1);
    expect(errors[0].failureKind).toBe("unavailable");
    expect((await tasks.get(SHIP))?.failureCount).toBe(0); // no target was acted on
  });
});
