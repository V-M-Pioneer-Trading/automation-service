import { isUnreconciled, RECONCILE_SETTLE_MS } from "./reconcileSettle";
import { isHalfBought } from "./contractFigures";
import type { DecisionContext, Planner } from "./planner";
import type { Pool } from "pg";
import type { Clock } from "./clock";
import { ContractRepo, type ContractRecord, type ContractStatus } from "./contractRepo";
import type { AutopilotState } from "./autopilotState";
import { EventLog } from "./eventLog";
import { logFailure } from "./failureDetail";
import { CopyNotFilledError, HAND_ACCEPT_TIMEOUT_MS, UpstreamCallError, type Contract, type UnlabelledClients } from "./gameClients";
import { acceptLabel } from "./workLabel";
import { KnobRepo } from "./knobs";
import { contractBreachesReserveFloor, floorCredits, paymentAhead } from "./scoring";
import type { ShipTaskRepo } from "./shipTaskRepo";
import { withTransaction } from "./transaction";

/**
 * What an operator may do with the contracts the autopilot looked at (meta#193): see the declined offers with the
 * numbers behind the decision, and accept one by hand.
 *
 * **The list makes no game call**: it joins Postgres with agent-service's stored copy (`getContracts`, `getAgent`,
 * and `getCopyStatus` only when a press left a block). **A press makes at most one game call**, and a repeat press, a
 * retry, a second tab or a replica never makes another: see {@link acceptByHand}.
 */

/** The wait of a press's outcome (meta#193): the reconcile's settle time, which the trade notes wait out too (meta#606). */
export const ACCEPT_SETTLE_MS = RECONCILE_SETTLE_MS;

/**
 * Presses in flight in this process (a fixed bound, not a knob). A press holds a pooled connection for its transaction
 * and takes a second for the marker; the pool has no connection timeout and the dispatch lock holds one for good, so an
 * unbounded burst could fill the pool with presses waiting on a lock whose holder waits for a connection. Over the cap a
 * press answers 409 `busy` before it takes a connection, a row lock or makes a call. Per process: a replica has its own.
 */
const MAX_PRESSES_IN_FLIGHT = 2;
let pressesInFlight = 0;

export type NotAcceptableReason = "not-workable" | "contracts-off" | "outcome-pending";
export type WaitingReason = "not-workable" | "not-live" | "manual" | "pinned-away" | "put-off" | "reserve-floor";

/** One contract the autopilot declined, or an accepted one nobody works yet. */
export interface ContractDecision {
  contractId: string;
  status: "declined" | "accepted";
  tradeSymbol: string;
  destinationWaypoint: string;
  /** Units still owed when the contract was evaluated. */
  units: number;
  /** Total payment, on accepted plus on fulfilled. */
  payment: number;
  /** The planner's estimate of what the contract costs (payment minus expected profit); null when it is unworkable. */
  expectedCost: number | null;
  /** Null when it is unworkable. */
  expectedProfit: number | null;
  /** Why it was declined: `unworkable` (nowhere to buy the good), `below-threshold` (below the minimum when it was last evaluated; the knob may have moved) or `reserve-floor` (accepting it would have broken the reserve floor then). Null for an accepted contract. */
  reason: "unworkable" | "below-threshold" | "reserve-floor" | null;
  /** The offer's deadline to accept; null for an accepted contract. */
  acceptBy: string | null;
  /** A declined offer the press would call the game for. False for an accepted contract: there is nothing to accept. */
  acceptable: boolean;
  /** Why a declined offer is not acceptable now; null when it is, and for an accepted contract. */
  notAcceptableReason: NotAcceptableReason | null;
  /** Whether an operator accepted it by hand. */
  operatorAccepted: boolean;
  /** For an accepted contract: why no ship works it yet; null when nothing holds it back. */
  waiting: WaitingReason | null;
}

export interface ContractDecisionDeps {
  pool: Pool;
  clock: Clock;
  clients: UnlabelledClients;
  knobs: KnobRepo;
  state: AutopilotState;
  tasks: ShipTaskRepo;
  /** Judges a half-bought contract for the read, from stored data (meta#607). */
  planner: Pick<Planner, "loadContext" | "takenUp" | "fuelPrice">;
}

/**
 * A refusal the caller answers with `status` and `message` (the codes are the contract; the controller maps this to its
 * `HttpError`, so this module knows nothing of HTTP beyond the numbers).
 */
export class ContractDecisionError extends Error {
  constructor(
    readonly status: 404 | 409 | 502 | 503,
    message: string
  ) {
    super(message);
  }
}

/** Also the rule for a negotiation whose outcome nobody saw (meta#511). An attempt (marked when its call starts) blocks the contract's press until a reconcile settled later than `attemptedAt` plus `ACCEPT_SETTLE_MS`. */
export const isAcceptBlocked = (attemptedAt: Date, lastReconciledAt: string | null): boolean =>
  isUnreconciled(attemptedAt, lastReconciledAt);

/** The block of `contract_accept_attempted`, committed on its own connection: it stands whatever happens to the caller. */
async function markAcceptAttempt(pool: Pool, clock: Clock, detail: { contractId: string; outcome: "started" | "refused"; actor: string | null }): Promise<void> {
  const marker = await pool.connect();
  try {
    await new EventLog(marker, clock).append("contract_accept_attempted", { ...detail, attemptedAt: clock.now().toISOString() });
  } finally {
    marker.release();
  }
}

/**
 * The autopilot's accept of an offer it declined before (meta#463), under the same row lock and marker as the press, so
 * the two, or two runs, never both accept. False where nothing was sent: the row is no longer `declined`, the accept
 * deadline has passed or `contract.taskWeight` is 0 (the press's refusals, judged now), an earlier attempt's outcome is
 * unknown, or the autopilot stopped being live. A failed call throws and leaves the marker.
 *
 * shortcut: a call that landed without its answer is healed by `refreshFromGame` as an operator's accept; tell the two
 * apart by the marker's actor if that preference ever matters.
 */
export async function acceptDeclined(
  deps: { pool: Pool; clock: Clock; clients: UnlabelledClients; isArmedLive: () => boolean },
  chosen: ContractRecord,
  offer: Contract
): Promise<boolean> {
  const { pool, clock, clients, isArmedLive } = deps;
  const { contractId } = chosen;
  return withTransaction(pool, async (client) => {
    const contracts = new ContractRepo(client, clock);
    if ((await contracts.getForUpdate(contractId))?.status !== "declined") return false;
    const attemptedAt = (await new EventLog(client, clock).acceptAttemptedAt([contractId])).get(contractId);
    if (attemptedAt !== undefined && isAcceptBlocked(attemptedAt, (await clients.getCopyStatus()).lastReconciledAt)) return false;
    if (!offerIsOpen(offer, clock.now().getTime()) || (await new KnobRepo(pool).get("contract.taskWeight")) <= 0) return false;
    await markAcceptAttempt(pool, clock, { contractId, outcome: "started", actor: "autopilot" });
    if (!isArmedLive()) return false;
    await clients.forWork(acceptLabel(chosen)).acceptContract(contractId, HAND_ACCEPT_TIMEOUT_MS);
    return contracts.reevaluate(chosen);
  });
}

/** A read of agent-service's stored copy, its failures worded for the caller: no copy yet is 503, anything else 502. */
async function storeRead<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (err) {
    if (!(err instanceof UpstreamCallError)) throw err;
    logFailure("contract_decisions_error", err);
    if (err instanceof CopyNotFilledError) throw new ContractDecisionError(503, "the stored copy does not exist yet; try again shortly");
    throw new ContractDecisionError(502, "a store the contracts read did not answer");
  }
}

export const offerIsOpen = (offer: Contract | undefined, now: number): offer is Contract =>
  offer !== undefined && !offer.accepted && !offer.fulfilled && Date.parse(offer.deadlineToAccept) > now;

export async function listContractDecisions(deps: ContractDecisionDeps): Promise<ContractDecision[]> {
  const { pool, clock, clients, knobs, state, tasks } = deps;
  const repo = new ContractRepo(pool, clock);
  // The copy first, then Postgres: a failed copy read leaves no query running behind the answer (meta#533).
  const [copy, agent, ships] = await Promise.all([
    storeRead(() => clients.getContracts()),
    storeRead(() => clients.getAgent()),
    storeRead(() => clients.getShips()),
  ]);
  const [rows, knobValues, taskRows] = await Promise.all([repo.listDecisions(), knobs.getValues(), tasks.listAll()]);
  // The fleet is the copy's ships (meta#198 W11), with their rows (a ship with no row yet is neither manual nor pinned).
  // `manual`: the fleet has ships and none is out of manual control. `pinned-away`: every ship out of it is pinned away
  // from contracts. A copy with no ships is neither (meta#198 T4): no rule speaks for a fleet that is not there. One
  // copy read, no game call.
  const rowOf = new Map(taskRows.map((t) => [t.shipSymbol, t]));
  const driven = ships.filter((s) => rowOf.get(s.symbol)?.manual !== true);
  const allManual = ships.length > 0 && driven.length === 0;
  const allPinnedAway = driven.length > 0 && driven.every((s) => {
    const pin = rowOf.get(s.symbol)?.pinnedKind ?? null;
    return pin !== null && pin !== "contract";
  });
  // The same committed spend the planner holds back (meta#198), over the copy fleet: each snapshot's cargo says what is
  // already bought; a row of a ship missing from the copy reserves nothing, as in the planner.
  const committedCredits = await repo.committedSpend(ships, await deps.planner.fuelPrice(knobValues));
  const credits = floorCredits({ credits: agent.credits, committedCredits });
  const offers = new Map(copy.map((c) => [c.id, c]));
  const now = clock.now().getTime();
  const shown = rows.filter((r) => r.status === "accepted" || offerIsOpen(offers.get(r.contractId), now));

  const blockedAt = await new EventLog(pool, clock).acceptAttemptedAt(shown.filter((r) => r.status === "declined").map((r) => r.contractId));
  const lastReconciledAt = blockedAt.size === 0 ? null : (await storeRead(() => clients.getCopyStatus())).lastReconciledAt;
  const live = state.getStatus() === "armed" && state.getMode() === "live";
  const contractsOn = knobValues["contract.taskWeight"] > 0;

  // A half-bought contract (meta#607) is shown as the planner judges it now, for the best ship that may take it: the
  // figures of the rest as that ship has to buy it. Where no market pays it in time the row's own figures stand, and a
  // put-off one says so. Stored reads only; where they fail, the row's figures stand.
  // A row that counts every unit left as aboard says nothing about a ship that holds none (they are on a ship taken by
  // hand): the rest is then shown at the best price there is, a loss included, and as unknown without one.
  const takers = driven.filter((s) => {
    const pin = rowOf.get(s.symbol)?.pinnedKind ?? null;
    return pin === null || pin === "contract";
  });
  const contexts = new Map<string, Promise<DecisionContext | null>>();
  const contextOfSystem = (system: string): Promise<DecisionContext | null> => {
    const known =
      contexts.get(system) ??
      deps.planner.loadContext(system, ships).catch((err: unknown) => {
        if (!(err instanceof UpstreamCallError)) throw err;
        logFailure("contract_decisions_error", err);
        return null;
      });
    contexts.set(system, known);
    return known;
  };
  const anew = new Map<string, ContractRecord | null>();
  const shownAs = new Map<string, ContractRecord>();
  for (const row of shown) {
    if (row.status !== "accepted" || !isHalfBought(row) || takers.length === 0) continue;
    const record = { ...row, deadline: offers.get(row.contractId)?.terms.deadline };
    const bestOf = async (losing: boolean) => {
      let best: ContractRecord | null = null;
      for (const ship of takers) {
        const context = await contextOfSystem(ship.nav.systemSymbol);
        const taken = context === null ? null : deps.planner.takenUp(record, ship, clock.now(), context, 0, losing);
        if (taken !== null && (best === null || taken.expectedProfit > best.expectedProfit)) best = taken;
      }
      return best;
    };
    const best = await bestOf(false);
    anew.set(row.contractId, best);
    if (best === null && row.restUnits === 0) shownAs.set(row.contractId, (await bestOf(true)) ?? { ...row, expectedProfit: NaN });
  }

  return shown.map((stored): ContractDecision => {
    const judgedAnew = anew.get(stored.contractId);
    const row = judgedAnew ?? shownAs.get(stored.contractId) ?? stored;
    const workable = row.procurementMarket !== null;
    const base = {
      contractId: row.contractId,
      tradeSymbol: row.tradeSymbol,
      destinationWaypoint: row.destinationWaypoint,
      units: row.unitsRequired,
      payment: row.totalPayment,
      expectedCost: workable && Number.isFinite(row.expectedProfit) ? paymentAhead(row) - row.expectedProfit : null,
      expectedProfit: Number.isFinite(row.expectedProfit) ? row.expectedProfit : null,
      operatorAccepted: row.operatorAccepted,
    };
    if (row.status === "accepted") {
      let waiting: WaitingReason | null = null;
      if (!workable) waiting = "not-workable";
      else if (!live) waiting = "not-live";
      else if (allManual) waiting = "manual";
      else if (allPinnedAway) waiting = "pinned-away";
      // A market that pays it in time ends the wait of a half-bought one before the planner's next look.
      else if (row.putOffAt !== undefined && !judgedAnew) waiting = "put-off";
      else if (contractBreachesReserveFloor({ contract: row, currentCredits: credits, reserveFloor: knobValues["credit.reserveFloor"] })) {
        waiting = "reserve-floor";
      }
      return { ...base, status: "accepted", reason: null, acceptBy: null, acceptable: false, notAcceptableReason: null, waiting };
    }
    const attemptedAt = blockedAt.get(row.contractId);
    const notAcceptableReason: NotAcceptableReason | null = !workable
      ? "not-workable"
      : !contractsOn
        ? "contracts-off"
        : attemptedAt !== undefined && isAcceptBlocked(attemptedAt, lastReconciledAt)
          ? "outcome-pending"
          : null;
    return {
      ...base,
      status: "declined",
      reason: workable ? (row.declineReason ?? "below-threshold") : "unworkable",
      acceptBy: offers.get(row.contractId)?.deadlineToAccept ?? null,
      acceptable: notAcceptableReason === null,
      notAcceptableReason,
      waiting: null,
    };
  });
}

/** What a press answers: the row as it stands, and whether this press called the game. */
export interface HandAcceptAnswer {
  contractId: string;
  status: ContractStatus;
  operatorAccepted: boolean;
  /** True only when this press sent the game call. */
  gameCall: boolean;
}

const answerOf = (row: ContractRecord, gameCall: boolean): HandAcceptAnswer => ({
  contractId: row.contractId,
  status: row.status,
  operatorAccepted: row.operatorAccepted,
  gameCall,
});

/**
 * The operator's press (meta#193): accept a declined contract by hand, bypassing `contract.minProfitThreshold` only.
 *
 * **Exactly one game call per press, and no call at all from a repeat press, a retry, a second tab or a replica.**
 * - One transaction holds the row `FOR UPDATE`, so a second press (here or on another replica) waits and then sees the
 *   result. A row no longer `declined` answers with its state and calls nothing.
 * - An offer the stored copy already shows accepted is recorded with no call.
 * - The press writes `contract_accept_attempted` BEFORE the call, committed on its own connection (so a death mid-call
 *   still leaves it; a marker that cannot be written means no call). Until a reconcile settled later than that start plus
 *   `ACCEPT_SETTLE_MS` has run, every press for the contract answers 409 `outcome-pending` without a call: the copy cannot
 *   yet say what the game did. A success makes the marker irrelevant (the row is no longer `declined`). A second call is
 *   possible only on a new press after such a reconcile showed the contract still not accepted, and then only if the earlier
 *   request was still executing at the game after that reconcile read it (see CLAUDE.md).
 * - A crash after the game accepted leaves the row `declined`; discovery's `refreshFromGame` promotes it from the copy.
 */
export async function acceptByHand(deps: Omit<ContractDecisionDeps, "state" | "tasks">, contractId: string, actor: string | null): Promise<HandAcceptAnswer> {
  if (pressesInFlight >= MAX_PRESSES_IN_FLIGHT) throw new ContractDecisionError(409, "busy");
  pressesInFlight += 1;
  try {
    return await press(deps, contractId, actor);
  } finally {
    pressesInFlight -= 1;
  }
}

async function press(deps: Omit<ContractDecisionDeps, "state" | "tasks">, contractId: string, actor: string | null): Promise<HandAcceptAnswer> {
  const { pool, clock, clients, knobs } = deps;
  const outcome = await withTransaction(pool, async (client): Promise<{ answer: HandAcceptAnswer } | { failure: "unknown" | "refused" }> => {
    const contracts = new ContractRepo(client, clock);
    const events = new EventLog(client, clock);
    const row = await contracts.getForUpdate(contractId);
    if (row === null) throw new ContractDecisionError(404, "no such contract");
    if (row.status !== "declined") return { answer: answerOf(row, false) };

    const record = async (offer: Contract, gameCall: boolean): Promise<{ answer: HandAcceptAnswer }> => {
      const status = offer.fulfilled ? "fulfilled" : "accepted";
      // Guarded on `declined`: the event follows only the writer that changed the row.
      if (await contracts.markOperatorAccepted(contractId, status)) {
        await events.append("contract_accepted", {
          contractId,
          payment: offer.terms.payment.onAccepted,
          expectedProfit: row.expectedProfit,
          by: "operator",
          actor,
          previousStatus: "declined",
          gameCall,
        });
      }
      return { answer: { ...answerOf(row, gameCall), status, operatorAccepted: true } };
    };
    const find = async (): Promise<Contract | undefined> => (await storeRead(() => clients.getContracts())).find((c) => c.id === contractId);
    const expired = (offer: Contract): boolean => Date.parse(offer.deadlineToAccept) <= clock.now().getTime();

    // Order: copy-accepted and expired first (the copy settles those with no call), then the block of an earlier attempt.
    const offer = await find();
    if (offer === undefined) throw new ContractDecisionError(409, "expired");
    if (offer.accepted) return await record(offer, false);
    if (expired(offer)) throw new ContractDecisionError(409, "expired");

    // A failed or interrupted earlier attempt: the copy cannot say yet what the game did, so no call.
    const attemptedAt = (await events.acceptAttemptedAt([contractId])).get(contractId);
    if (attemptedAt !== undefined && isAcceptBlocked(attemptedAt, (await storeRead(() => clients.getCopyStatus())).lastReconciledAt)) {
      throw new ContractDecisionError(409, "outcome-pending");
    }
    if (row.procurementMarket === null) throw new ContractDecisionError(409, "not-workable");
    if ((await knobs.getValues())["contract.taskWeight"] <= 0) throw new ContractDecisionError(409, "contracts-off");

    // The block exists BEFORE the call can reach the game, committed on its own connection (the press's transaction
    // and its row lock stay open): a process killed mid-call, a lost connection or any error from the call leaves it
    // standing, and a marker that cannot be written (500) means no call at all. It takes a second pooled connection per
    // press; `MAX_PRESSES_IN_FLIGHT` keeps that from filling the pool. The event is not an outcome: every press that gets
    // this far leaves one, a successful one included.
    // Stamped once the connection is held, so the stamp is not earlier than the call it guards.
    const markAttempt = (outcome: "started" | "refused") => markAcceptAttempt(pool, clock, { contractId, outcome, actor });
    await markAttempt("started");

    let failure: "unknown" | "refused" = "unknown";
    try {
      await clients.forWork(acceptLabel(row)).acceptContract(contractId, HAND_ACCEPT_TIMEOUT_MS);
    } catch (err) {
      if (!(err instanceof UpstreamCallError)) throw err; // the marker stands: the next press is blocked
      logFailure("contract_hand_accept_error", err);
      if (err.kind === "rejected") {
        // The game refused: the copy is read once to tell an accept that landed anyway, an expiry, and a plain refusal apart.
        // A failed re-read was already logged by `storeRead`; the outcome then stays unknown.
        const again = await find().catch(() => "unreadable" as const);
        if (again !== "unreadable") {
          if (again?.accepted === true) return await record(again, true);
          if (again === undefined || expired(again)) throw new ContractDecisionError(409, "expired");
          failure = "refused";
          await markAttempt("refused");
        }
      }
      return { failure };
    }
    return await record(offer, true);
  });
  if ("failure" in outcome) {
    throw outcome.failure === "refused" ? new ContractDecisionError(409, "refused") : new ContractDecisionError(502, "outcome-unknown");
  }
  return outcome.answer;
}
