import type { Pool } from "pg";
import { AutopilotState } from "../autopilotState";
import { acceptByHand, ContractDecisionError, listContractDecisions, type ContractDecisionDeps } from "../contractDecisions";
import { ContractRepo, type ContractRecord } from "../contractRepo";

import { createPool, migrate } from "../db";
import { EventLog } from "../eventLog";
import { CopyNotFilledError, UpstreamCallError, type Contract, type CopyStatus } from "../gameClients";
import { KnobRepo } from "../knobs";
import { MarketIntelRepo } from "../marketIntelRepo";
import { ObservationRepo } from "../observations";
import { Planner } from "../planner";
import { ShipTaskRepo } from "../shipTaskRepo";
import { FakeClock } from "../testSupport/fakeClock";
import { fakeGameClients, type FakeClients } from "../testSupport/fakeGameClients";
import { databaseUrl } from "../testSupport/databaseUrl";
import { resetDatabase } from "../testSupport/resetDatabase";

/**
 * meta#193: the Contracts read and the operator's press. The game clients are the fake seam and count every call per
 * method: an unstubbed one rejects, so a call nobody expected fails loudly. The one rule under test is
 * "exactly one accept call per press, and none from a repeat press, a retry or a second connection".
 */
const NOW = new Date("2026-01-01T00:00:00Z");
const FUTURE = "2026-02-01T00:00:00Z";
const PAST = "2025-12-31T00:00:00Z";
const SHIP = "MINING-1";
const ACTOR = "user_operator";

describe("Contracts read and hand accept (meta#193)", () => {
  let pool: Pool;
  let clock: FakeClock;
  let counts: Record<string, number | undefined>;
  let copy: Contract[];
  let credits: number;
  let status: CopyStatus;
  let acceptTimeouts: (number | undefined)[];
  let acceptOutcome: "ok" | "unavailable" | "rejected";
  let beforeAccept: (() => void) | null;
  let hold: Promise<void> | null;
  let fleet: string[];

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
    counts = {};
    copy = [];
    credits = 1_000_000;
    status = { lastReconciledAt: null, reconciling: false, startedAt: NOW.toISOString(), latestDifferenceId: 0 };
    acceptTimeouts = [];
    acceptOutcome = "ok";
    beforeAccept = null;
    hold = null;
    fleet = [SHIP];
  });

  const count = (name: string): void => {
    counts[name] = (counts[name] ?? 0) + 1;
  };
  const clients = (): FakeClients =>
    fakeGameClients({
      getContracts: () => {
        count("getContracts");
        return Promise.resolve(copy.map((c) => ({ ...c })));
      },
      getAgent: () => {
        count("getAgent");
        return Promise.resolve({ credits });
      },
      // meta#198: the Contracts read's fleet is the copy's ship list; one ship here.
      getShips: () => {
        count("getShips");
        return Promise.resolve(
          fleet.map((symbol) => ({
            symbol,
            nav: { systemSymbol: "X1", waypointSymbol: "X1-DEST", status: "DOCKED" as const, route: { arrival: FUTURE } },
            cooldown: { expiration: null },
            fuel: { current: 100, capacity: 100 },
            cargo: { units: 0, capacity: 40, inventory: [] },
          }))
        );
      },
      getCopyStatus: () => {
        count("getCopyStatus");
        return Promise.resolve({ ...status });
      },
      acceptContract: (id: string, timeoutMs?: number) => {
        count("acceptContract");
        acceptTimeouts.push(timeoutMs);
        beforeAccept?.();
        return (hold ?? Promise.resolve()).then(() => {
          if (acceptOutcome === "unavailable") throw new UpstreamCallError("no answer", "unavailable");
          if (acceptOutcome === "rejected") throw new UpstreamCallError("refused", "rejected");
          const offer = copy.find((c) => c.id === id);
          if (offer !== undefined) offer.accepted = true;
          return { agent: { credits }, contract: offer ?? copy[0] };
        });
      },
    });

  // A fresh deps object per press is a restart as far as this code is concerned: nothing is kept in memory.
  const deps = (state = new AutopilotState()): ContractDecisionDeps => ({
    pool,
    clock,
    clients: clients(),
    knobs: new KnobRepo(pool),
    state,
    tasks: new ShipTaskRepo(pool, clock),
    planner: new Planner(clients(), new KnobRepo(pool), new ObservationRepo(pool, clock), new ContractRepo(pool, clock), new MarketIntelRepo(pool, clock), new ShipTaskRepo(pool, clock)),
  });
  const press = (id = "C-1") => acceptByHand(deps(), id, ACTOR);
  const list = (state?: AutopilotState) => listContractDecisions(deps(state));
  const refused = async (id = "C-1"): Promise<{ status: number; message: string }> => {
    try {
      await press(id);
    } catch (err) {
      if (err instanceof ContractDecisionError) return { status: err.status, message: err.message };
      throw err;
    }
    throw new Error("the press was expected to be refused");
  };

  const offer = (id: string, overrides: Partial<Contract> = {}): Contract => ({
    id,
    factionSymbol: "COSMIC",
    type: "PROCUREMENT",
    terms: { deadline: "2026-06-01T00:00:00Z", payment: { onAccepted: 1_000, onFulfilled: 9_000 }, deliver: [{ tradeSymbol: "IRON_ORE", destinationSymbol: "X1-DEST", unitsRequired: 10, unitsFulfilled: 0 }] },
    accepted: false,
    fulfilled: false,
    expiration: "2026-07-01T00:00:00Z",
    deadlineToAccept: FUTURE,
    ...overrides,
  });
  const record = (id: string, overrides: Partial<ContractRecord> = {}): Promise<void> =>
    new ContractRepo(pool, clock).record({
      contractId: id,
      tradeSymbol: "IRON_ORE",
      destinationWaypoint: "X1-DEST",
      unitsRequired: 10,
      totalPayment: 10_000,
      status: "declined",
      expectedProfit: -200,
      cycleHours: 1,
      travelDistance: 10,
      procurementMarket: "X1-MARKET",
      operatorAccepted: false,
      ...overrides,
    });
  const declinedOffer = async (id = "C-1"): Promise<void> => {
    await record(id);
    copy.push(offer(id));
  };
  const events = async (type: string) => (await new EventLog(pool, clock).list(500)).filter((e) => e.type === type);
  const row = async (id = "C-1") => {
    const r = await new ContractRepo(pool, clock).get(id);
    if (r === null) throw new Error("no row");
    return r;
  };
  const accepts = (): number => counts.acceptContract ?? 0;

  describe("the list", () => {
    it("shows an open declined offer with the numbers behind the decision, and makes no game call but the stored reads", async () => {
      await declinedOffer();
      const rows = await list();
      expect(rows).toEqual([
        {
          contractId: "C-1",
          status: "declined",
          tradeSymbol: "IRON_ORE",
          destinationWaypoint: "X1-DEST",
          units: 10,
          payment: 10_000,
          expectedCost: 10_200,
          expectedProfit: -200,
          reason: "below-threshold",
          acceptBy: FUTURE,
          acceptable: true,
          notAcceptableReason: null,
          operatorAccepted: false,
          waiting: null,
        },
      ]);
      expect(counts).toEqual({ getContracts: 1, getAgent: 1, getShips: 1 });
    });

    it("leaves out an expired offer, one the copy no longer has and one the copy shows accepted", async () => {
      await record("C-OLD");
      copy.push(offer("C-OLD", { deadlineToAccept: PAST }));
      await record("C-GONE");
      await record("C-DONE");
      copy.push(offer("C-DONE", { accepted: true }));
      await declinedOffer("C-OPEN");
      expect((await list()).map((r) => r.contractId)).toEqual(["C-OPEN"]);
    });

    it("lists an unworkable offer, not acceptable, with null cost and profit", async () => {
      await record("C-1", { procurementMarket: null, expectedProfit: -Infinity });
      copy.push(offer("C-1"));
      const [only] = await list();
      expect(only).toMatchObject({ reason: "unworkable", expectedCost: null, expectedProfit: null, acceptable: false, notAcceptableReason: "not-workable" });
    });

    it("says contracts-off when contract.taskWeight is 0", async () => {
      await declinedOffer();
      await pool.query("UPDATE knob SET value = 0 WHERE name = 'contract.taskWeight'");
      expect((await list())[0]).toMatchObject({ acceptable: false, notAcceptableReason: "contracts-off" });
    });

    it("answers CopyNotFilledError's 503 when the stored copy does not exist, and calls nothing else", async () => {
      await declinedOffer();
      const failing = fakeGameClients({
        getContracts: () => Promise.reject(new CopyNotFilledError("503", "unavailable", "GET /copy/contracts: 503", { status: 503 })),
        getAgent: () => Promise.resolve({ credits }),
      });
      await expect(listContractDecisions({ ...deps(), clients: failing })).rejects.toMatchObject({ status: 503 });
    });

    describe("accepted contracts and what they wait for", () => {
      const waiting = async (state = new AutopilotState()) => (await list(state)).find((r) => r.contractId === "C-A")?.waiting;
      const live = () => {
        const state = new AutopilotState();
        state.arm("live");
        return state;
      };
      beforeEach(async () => {
        await record("C-A", { status: "accepted", operatorAccepted: true });
      });

      it("nothing: null", async () => {
        expect(await waiting(live())).toBeNull();
      });
      it("not live: paused, shadow, disarmed", async () => {
        expect(await waiting()).toBe("not-live");
        const shadow = new AutopilotState();
        shadow.arm("shadow");
        expect(await waiting(shadow)).toBe("not-live");
      });
      it("manual", async () => {
        await new ShipTaskRepo(pool, clock).takeManualControl(SHIP);
        expect(await waiting(live())).toBe("manual");
      });
      it("pinned away: mining and scout, not contract", async () => {
        const tasks = new ShipTaskRepo(pool, clock);
        await tasks.getOrCreate(SHIP);
        await tasks.setPin(SHIP, "mining");
        expect(await waiting(live())).toBe("pinned-away");
        await tasks.setPin(SHIP, "contract");
        expect(await waiting(live())).toBeNull();
      });
      it("manual and pinned away speak for the whole copy fleet (meta#198): one other ship free to fly it is no wait", async () => {
        const tasks = new ShipTaskRepo(pool, clock);
        fleet = [SHIP, "OTHER-2"];
        await tasks.takeManualControl(SHIP);
        expect(await waiting(live())).toBeNull(); // OTHER-2 is out of manual control
        await tasks.getOrCreate("OTHER-2");
        await tasks.setPin("OTHER-2", "scout");
        expect(await waiting(live())).toBe("pinned-away"); // every ship out of manual control is pinned away
        await tasks.takeManualControl("OTHER-2");
        expect(await waiting(live())).toBe("manual"); // no ship of the copy is out of manual control
        fleet = [SHIP, "OTHER-2", "NEW-3"]; // a ship new in the copy, no row yet: it may fly it
        expect(await waiting(live())).toBeNull();
      });
      it("a copy with no ships is neither manual nor pinned away (meta#198 T4)", async () => {
        fleet = [];
        expect(await waiting(live())).toBeNull();
      });
      it("reserve floor, by the planner's own rule", async () => {
        credits = 10_000; // cost 10,200
        expect(await waiting(live())).toBe("reserve-floor");
      });
      it("not workable comes first", async () => {
        await record("C-A2", { status: "accepted", procurementMarket: null, expectedProfit: -Infinity });
        credits = 0;
        expect((await list()).find((r) => r.contractId === "C-A2")?.waiting).toBe("not-workable");
      });
      it("is not acceptable (it is accepted already)", async () => {
        expect((await list()).find((r) => r.contractId === "C-A")).toMatchObject({ status: "accepted", acceptable: false, notAcceptableReason: null, acceptBy: null, operatorAccepted: true });
      });
    });
  });

  describe("the press", () => {
    it("calls the game once, with the long timeout; records accepted and operator_accepted; one event with the actor", async () => {
      await declinedOffer();
      const answer = await press();
      expect(answer).toEqual({ contractId: "C-1", status: "accepted", operatorAccepted: true, gameCall: true });
      expect(accepts()).toBe(1);
      expect(acceptTimeouts[0]).toBeGreaterThanOrEqual(35_000);
      expect(await row()).toMatchObject({ status: "accepted", operatorAccepted: true });
      const logged = await events("contract_accepted");
      expect(logged).toHaveLength(1);
      expect(logged[0].detail).toEqual({ contractId: "C-1", payment: 1_000, expectedProfit: -200, by: "operator", actor: ACTOR, previousStatus: "declined", gameCall: true });
    });

    it("a repeat press on an accepted row makes no game call at all, writes no event, and answers the state", async () => {
      await declinedOffer();
      await press();
      const before = { ...counts };
      const again = await press();
      expect(again).toEqual({ contractId: "C-1", status: "accepted", operatorAccepted: true, gameCall: false });
      expect(counts).toEqual(before);
      expect(await events("contract_accepted")).toHaveLength(1);
    });

    it("a concurrent double press, on two connections, makes one call and one event", async () => {
      await declinedOffer();
      const [a, b] = await Promise.all([press(), press()]);
      expect([a.gameCall, b.gameCall].sort()).toEqual([false, true]);
      expect(accepts()).toBe(1);
      expect(await events("contract_accepted")).toHaveLength(1);
    });

    it("a press while the first still waits on the game waits for the row lock and then calls nothing", async () => {
      await declinedOffer();
      let second: Promise<unknown> | null = null;
      beforeAccept = () => {
        second = press();
      };
      await press();
      await (second as Promise<unknown> | null);
      expect(accepts()).toBe(1);
    });

    it("404 for an unknown contract, with no call", async () => {
      expect(await refused("C-NONE")).toEqual({ status: 404, message: "no such contract" });
      expect(counts).toEqual({});
    });

    describe("refusals before any call", () => {
      it("the deadline passed: 409 expired", async () => {
        await record("C-1");
        copy.push(offer("C-1", { deadlineToAccept: PAST }));
        expect(await refused()).toEqual({ status: 409, message: "expired" });
        expect(accepts()).toBe(0);
        expect(await events("contract_accept_attempted")).toHaveLength(0);
      });
      it("the offer is gone from the copy: 409 expired", async () => {
        await record("C-1");
        expect(await refused()).toEqual({ status: 409, message: "expired" });
        expect(accepts()).toBe(0);
      });
      it("unworkable: 409 not-workable", async () => {
        await record("C-1", { procurementMarket: null, expectedProfit: -Infinity });
        copy.push(offer("C-1"));
        expect(await refused()).toEqual({ status: 409, message: "not-workable" });
        expect(accepts()).toBe(0);
      });
      it("contract.taskWeight 0: 409 contracts-off", async () => {
        await declinedOffer();
        await pool.query("UPDATE knob SET value = 0 WHERE name = 'contract.taskWeight'");
        expect(await refused()).toEqual({ status: 409, message: "contracts-off" });
        expect(accepts()).toBe(0);
      });
      it("a stored copy that does not exist: 503, no call", async () => {
        await declinedOffer();
        const failing = fakeGameClients({ getContracts: () => Promise.reject(new CopyNotFilledError("503", "unavailable", "GET /copy/contracts: 503", { status: 503 })) });
        await expect(acceptByHand({ ...deps(), clients: failing }, "C-1", ACTOR)).rejects.toMatchObject({ status: 503 });
        expect((await row()).status).toBe("declined");
      });
    });

    it("an offer the copy already shows accepted is recorded with no game call, and the event says so", async () => {
      await record("C-1");
      copy.push(offer("C-1", { accepted: true }));
      expect(await press()).toMatchObject({ status: "accepted", gameCall: false });
      expect(accepts()).toBe(0);
      expect((await events("contract_accepted"))[0].detail).toMatchObject({ gameCall: false, by: "operator", actor: ACTOR });
    });

    it("one the copy shows fulfilled is recorded fulfilled", async () => {
      await record("C-1");
      copy.push(offer("C-1", { accepted: true, fulfilled: true }));
      expect(await press()).toMatchObject({ status: "fulfilled", gameCall: false });
    });

    describe("a call that did not succeed blocks the next one until a reconcile (task 295)", () => {
      const reconciledAt = (secondsAfterAttempt: number): string => new Date(NOW.getTime() + secondsAfterAttempt * 1000).toISOString();

      it("T1/T6: unavailable answers 502, leaves the row declined, commits one blocked event; the next press calls nothing", async () => {
        await declinedOffer();
        acceptOutcome = "unavailable";
        expect(await refused()).toEqual({ status: 502, message: "outcome-unknown" });
        expect(await row()).toMatchObject({ status: "declined", operatorAccepted: false });
        const marker = await events("contract_accept_attempted");
        expect(marker).toHaveLength(1);
        expect(marker[0].detail).toMatchObject({ contractId: "C-1", outcome: "started", actor: ACTOR, attemptedAt: NOW.toISOString() });
        expect(await events("contract_accepted")).toHaveLength(0);

        acceptOutcome = "ok"; // the game would now accept: it must not be asked
        expect(await refused()).toEqual({ status: 409, message: "outcome-pending" });
        expect(accepts()).toBe(1);
        expect(await events("contract_accept_attempted")).toHaveLength(1); // the refused press wrote nothing
      });

      it("T2: a refusal that is not an expiry blocks the same way, outcome refused", async () => {
        await declinedOffer();
        acceptOutcome = "rejected";
        expect(await refused()).toEqual({ status: 409, message: "refused" });
        expect((await events("contract_accept_attempted"))[0].detail).toMatchObject({ outcome: "refused" });
        expect(await refused()).toEqual({ status: 409, message: "outcome-pending" });
        expect(accepts()).toBe(1);
      });

      it("a refusal after the deadline is expired, and the row stays declined", async () => {
        await declinedOffer();
        acceptOutcome = "rejected";
        beforeAccept = () => {
          clock.advance(40 * 24 * 3600 * 1000); // the deadline passes while the call is out
        };
        expect(await refused()).toEqual({ status: 409, message: "expired" });
        expect(accepts()).toBe(1);
        // The block never hides an expiry: once the deadline has passed the press answers expired, not outcome-pending.
        expect(await refused()).toEqual({ status: 409, message: "expired" });
        expect(accepts()).toBe(1);
      });

      it("a refusal that the re-read shows landed anyway is recorded accepted, with the call counted", async () => {
        await declinedOffer();
        acceptOutcome = "rejected";
        beforeAccept = () => {
          copy[0].accepted = true;
        };
        expect(await press()).toMatchObject({ status: "accepted", gameCall: true });
        expect(accepts()).toBe(1);
        expect(await events("contract_accepted")).toHaveLength(1);
      });

      it("T4: a reconcile 10 s, 60 s or exactly 135 s after the attempt does not unblock", async () => {
        await declinedOffer();
        acceptOutcome = "unavailable";
        await refused();
        for (const seconds of [10, 60, 135]) {
          status.lastReconciledAt = reconciledAt(seconds);
          expect(await refused()).toEqual({ status: 409, message: "outcome-pending" });
        }
        expect(accepts()).toBe(1);
      });

      it("T3: a reconcile at 136 s with the copy still unaccepted lets a new press call, once (total 2)", async () => {
        await declinedOffer();
        acceptOutcome = "unavailable";
        await refused();
        status.lastReconciledAt = reconciledAt(136);
        acceptOutcome = "ok";
        expect(await press()).toMatchObject({ status: "accepted", gameCall: true });
        expect(accepts()).toBe(2);
      });

      it("T3: with the copy accepted after the reconcile the press records it with zero further calls", async () => {
        await declinedOffer();
        acceptOutcome = "unavailable";
        await refused();
        status.lastReconciledAt = reconciledAt(136);
        copy[0].accepted = true; // the game did accept the earlier press
        expect(await press()).toMatchObject({ status: "accepted", gameCall: false });
        expect(accepts()).toBe(1);
      });

      it("the accepted copy wins even before any reconcile: recorded with no call (the heal of a lost answer)", async () => {
        await declinedOffer();
        acceptOutcome = "unavailable";
        await refused();
        copy[0].accepted = true;
        expect(await press()).toMatchObject({ gameCall: false });
        expect(accepts()).toBe(1);
      });

      it("T5: the block is kept in the event log, so a restart (a rebuilt app on the same database) keeps it", async () => {
        await declinedOffer();
        acceptOutcome = "unavailable";
        await refused();
        // `deps()` builds every collaborator anew per press: nothing but Postgres carries over.
        acceptOutcome = "ok";
        expect(await refused()).toEqual({ status: 409, message: "outcome-pending" });
        expect(accepts()).toBe(1);
      });

      it("a concurrent pair after a failed attempt: both answer outcome-pending, no call", async () => {
        await declinedOffer();
        acceptOutcome = "unavailable";
        await refused();
        const results = await Promise.allSettled([press(), press()]);
        expect(results.map((r) => (r.status === "rejected" ? (r.reason as ContractDecisionError).message : "ok"))).toEqual(["outcome-pending", "outcome-pending"]);
        expect(accepts()).toBe(1);
      });

      it("T7: the list shows acceptable false / outcome-pending, and acceptable again after the reconcile", async () => {
        await declinedOffer();
        acceptOutcome = "unavailable";
        await refused();
        expect((await list())[0]).toMatchObject({ acceptable: false, notAcceptableReason: "outcome-pending" });
        status.lastReconciledAt = reconciledAt(136);
        expect((await list())[0]).toMatchObject({ acceptable: true, notAcceptableReason: null });
      });

      // A pool whose checked-out clients fail the first query that matches `failing`.
      const poolFailing = (failing: string): Pool =>
        new Proxy(pool, {
          get: (target, prop: string | symbol) => {
            if (prop !== "connect") return Reflect.get(target, prop) as unknown;
            return async () => {
              const client = await target.connect();
              return new Proxy(client, {
                get: (c, p: string | symbol) => {
                  if (p !== "query") return Reflect.get(c, p) as unknown;
                  return (text: unknown, ...rest: unknown[]) => {
                    if (typeof text === "string" && text.includes(failing)) return Promise.reject(new Error("write failed"));
                    return (c.query as (...a: unknown[]) => unknown)(text, ...rest);
                  };
                },
              });
            };
          },
        });

      it("the game accepted but recording failed: the next press records from the copy with no further call", async () => {
        await declinedOffer();
        await expect(acceptByHand({ ...deps(), pool: poolFailing("UPDATE contract SET status") }, "C-1", ACTOR)).rejects.toThrow("write failed");
        expect(accepts()).toBe(1);
        expect((await row()).status).toBe("declined");
        expect(await press()).toMatchObject({ status: "accepted", gameCall: false });
        expect(accepts()).toBe(1);
      });

      it("a marker that cannot be written is a 500 and NO call at all, and the next press is not blocked by it", async () => {
        await declinedOffer();
        const broken = poolFailing("INSERT INTO event_log");
        await expect(acceptByHand({ ...deps(), pool: broken }, "C-1", ACTOR)).rejects.toThrow("write failed");
        expect(accepts()).toBe(0);
        expect((await row()).status).toBe("declined");
        expect(await press()).toMatchObject({ status: "accepted", gameCall: true });
        expect(accepts()).toBe(1);
      });

      it("the process dies during the call (nothing after the marker runs): the next press is blocked", async () => {
        await declinedOffer();
        beforeAccept = () => {
          throw new Error("process killed mid-call");
        };
        await expect(press()).rejects.toThrow("process killed");
        beforeAccept = null;
        acceptOutcome = "ok";
        expect(await refused()).toEqual({ status: 409, message: "outcome-pending" });
        expect(accepts()).toBe(1);
        expect((await row()).status).toBe("declined");
      });

      describe("a burst of presses cannot freeze the pool", () => {
        it("at most 2 presses are in flight: a third answers busy before any call, and the two complete", async () => {
          await declinedOffer("C-1");
          await declinedOffer("C-2");
          await declinedOffer("C-3");
          let release: () => void = () => undefined;
          hold = new Promise<void>((resolve) => {
            release = resolve;
          });
          let entered = 0;
          const bothIn = new Promise<void>((resolve) => {
            beforeAccept = () => {
              entered += 1;
              if (entered === 2) resolve();
            };
          });
          const first = press("C-1");
          const second = press("C-2");
          await bothIn;
          expect(await refused("C-3")).toEqual({ status: 409, message: "busy" });
          expect(accepts()).toBe(2); // the loser made no call
          release();
          await Promise.all([first, second]);
          expect(accepts()).toBe(2);
          expect((await row("C-3")).status).toBe("declined");
          expect(await press("C-3")).toMatchObject({ gameCall: true }); // the slot is free again
        });

        it("a burst far larger than a 4-connection pool neither hangs nor calls twice", async () => {
          const small = createPool(databaseUrl());
          small.options.max = 4;
          try {
            await declinedOffer("C-1");
            const results = await Promise.allSettled(Array.from({ length: 12 }, () => acceptByHand({ ...deps(), pool: small }, "C-1", ACTOR)));
            const busy = results.filter((r) => r.status === "rejected" && (r.reason as ContractDecisionError).message === "busy");
            expect(busy.length).toBe(10);
            expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
            expect(accepts()).toBe(1);
            expect(await events("contract_accepted")).toHaveLength(1);
          } finally {
            await small.end();
          }
        });
      });

      it("a plain Error from the call (not an upstream failure) leaves the block too, and a restart keeps it", async () => {
        await declinedOffer();
        beforeAccept = () => {
          throw new TypeError("body read aborted");
        };
        await expect(press()).rejects.toThrow("body read aborted");
        beforeAccept = null;
        expect(await refused()).toEqual({ status: 409, message: "outcome-pending" }); // fresh deps: a restart
        expect(accepts()).toBe(1);
      });

      it("the latest of two markers wins: a refusal's marker moves the window past the first", async () => {
        await declinedOffer();
        acceptOutcome = "rejected";
        beforeAccept = () => {
          clock.advance(100_000);
        };
        expect(await refused()).toEqual({ status: 409, message: "refused" });
        // Markers at 0 s and 100 s: a reconcile at 136 s is past the first but not the second (100 + 135).
        status.lastReconciledAt = reconciledAt(136);
        expect(await refused()).toEqual({ status: 409, message: "outcome-pending" });
        expect(accepts()).toBe(1);
        status.lastReconciledAt = reconciledAt(236);
        acceptOutcome = "ok";
        expect(await press()).toMatchObject({ gameCall: true });
      });

      it("a block never hides an expiry, and copy-accepted comes before both", async () => {
        await declinedOffer();
        acceptOutcome = "unavailable";
        await refused();
        copy[0].deadlineToAccept = PAST;
        expect(await refused()).toEqual({ status: 409, message: "expired" });
        copy[0].accepted = true;
        expect(await press()).toMatchObject({ gameCall: false });
      });
    });

    it("R4: a declined row the copy shows accepted is promoted by discovery's refresh with no game call, and logged by the caller", async () => {
      await declinedOffer();
      acceptOutcome = "unavailable";
      await refused();
      copy[0].accepted = true;
      const promoted = await new ContractRepo(pool, clock).refreshFromGame(copy);
      expect(promoted).toEqual(["C-1"]);
      expect(await row()).toMatchObject({ status: "accepted", operatorAccepted: true });
      expect(await new ContractRepo(pool, clock).refreshFromGame(copy)).toEqual([]); // once
      expect(accepts()).toBe(1);
    });

    it("R4: a fulfilled contract promotes to fulfilled", async () => {
      await declinedOffer();
      copy[0].accepted = true;
      copy[0].fulfilled = true;
      await new ContractRepo(pool, clock).refreshFromGame(copy);
      expect((await row()).status).toBe("fulfilled");
    });
  });
});
