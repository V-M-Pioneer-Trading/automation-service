import type { Pool } from "pg";
import type { Clock } from "./clock";
import { ContractRepo, type ContractRecord, type ContractStatus } from "./contractRepo";
import { HttpError } from "./controllers/support";
import type { AutopilotState } from "./autopilotState";
import { EventLog } from "./eventLog";
import { logFailure } from "./failureDetail";
import { CopyNotFilledError, HAND_ACCEPT_TIMEOUT_MS, UpstreamCallError, type Contract, type GameClients } from "./gameClients";
import type { KnobRepo } from "./knobs";
import { contractBreachesReserveFloor } from "./scoring";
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

/** How long after a failed attempt a reconcile still counts as possibly older than the game's answer: agent-service waits 30 s for the game, and a request may still sit queued at the gateway. */
const BLOCK_MARGIN_MS = 60_000;

export type NotAcceptableReason = "not-workable" | "contracts-off" | "outcome-pending";
export type WaitingReason = "not-workable" | "not-live" | "manual" | "pinned-away" | "reserve-floor";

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
  /** Why it was declined: `unworkable` (nowhere to buy the good) or `below-threshold` (below the minimum when it was evaluated; the knob may have moved). Null for an accepted contract. */
  reason: "unworkable" | "below-threshold" | null;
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
  clients: GameClients;
  knobs: KnobRepo;
  state: AutopilotState;
  tasks: ShipTaskRepo;
  /** The ship the autopilot dispatches. */
  shipSymbol: string;
}

/** A failed attempt blocks the contract's press until a reconcile later than `attemptedAt` plus the margin has run. */
export const isAcceptBlocked = (attemptedAt: Date, lastReconciledAt: string | null): boolean =>
  lastReconciledAt === null || Date.parse(lastReconciledAt) <= attemptedAt.getTime() + BLOCK_MARGIN_MS;

/** A read of agent-service's stored copy, its failures worded for the caller: no copy yet is 503, anything else 502. */
async function storeRead<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (err) {
    if (!(err instanceof UpstreamCallError)) throw err;
    logFailure("contract_decisions_error", err);
    if (err instanceof CopyNotFilledError) throw new HttpError(503, "the stored copy does not exist yet; try again shortly");
    throw new HttpError(502, "a store the contracts read did not answer");
  }
}

const offerIsOpen = (offer: Contract | undefined, now: number): offer is Contract =>
  offer !== undefined && !offer.accepted && !offer.fulfilled && Date.parse(offer.deadlineToAccept) > now;

export async function listContractDecisions(deps: ContractDecisionDeps): Promise<ContractDecision[]> {
  const { pool, clock, clients, knobs, state, tasks, shipSymbol } = deps;
  const [rows, copy, agent, knobValues, task] = await Promise.all([
    new ContractRepo(pool, clock).listDecisions(),
    storeRead(() => clients.getContracts()),
    storeRead(() => clients.getAgent()),
    knobs.getValues(),
    tasks.get(shipSymbol),
  ]);
  const offers = new Map(copy.map((c) => [c.id, c]));
  const now = clock.now().getTime();
  const shown = rows.filter((r) => r.status === "accepted" || offerIsOpen(offers.get(r.contractId), now));

  const blockedAt = await new EventLog(pool, clock).acceptBlockedAt(shown.filter((r) => r.status === "declined").map((r) => r.contractId));
  const lastReconciledAt = blockedAt.size === 0 ? null : (await storeRead(() => clients.getCopyStatus())).lastReconciledAt;
  const live = state.getStatus() === "armed" && state.getMode() === "live";
  const contractsOn = knobValues["contract.taskWeight"] > 0;

  return shown.map((row): ContractDecision => {
    const workable = row.procurementMarket !== null;
    const base = {
      contractId: row.contractId,
      tradeSymbol: row.tradeSymbol,
      destinationWaypoint: row.destinationWaypoint,
      units: row.unitsRequired,
      payment: row.totalPayment,
      expectedCost: workable && Number.isFinite(row.expectedProfit) ? row.totalPayment - row.expectedProfit : null,
      expectedProfit: Number.isFinite(row.expectedProfit) ? row.expectedProfit : null,
      operatorAccepted: row.operatorAccepted,
    };
    if (row.status === "accepted") {
      let waiting: WaitingReason | null = null;
      if (!workable) waiting = "not-workable";
      else if (!live) waiting = "not-live";
      else if (task?.manual === true) waiting = "manual";
      else if (task?.pinnedKind != null && task.pinnedKind !== "contract") waiting = "pinned-away";
      else if (contractBreachesReserveFloor({ contract: row, currentCredits: agent.credits, reserveFloor: knobValues["credit.reserveFloor"] })) {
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
      reason: workable ? "below-threshold" : "unworkable",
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
 * - A call that ended without success (outcome unknown, or the game refused) leaves one `contract_accept_blocked`
 *   event, committed with the row unchanged. Until a reconcile later than that attempt plus a minute has run, every
 *   press for the contract answers 409 `outcome-pending` without a call: the copy cannot yet say what the game did.
 *   A second call is therefore possible only on a new press after that reconcile showed the contract still not accepted.
 * - A crash after the game accepted leaves the row `declined`; discovery's `refreshFromGame` promotes it from the copy.
 */
export async function acceptByHand(deps: Omit<ContractDecisionDeps, "state" | "tasks" | "shipSymbol">, contractId: string, actor: string | null): Promise<HandAcceptAnswer> {
  const { pool, clock, clients, knobs } = deps;
  const outcome = await withTransaction(pool, async (client): Promise<{ answer: HandAcceptAnswer } | { failure: "unknown" | "refused" }> => {
    const contracts = new ContractRepo(client, clock);
    const events = new EventLog(client, clock);
    const row = await contracts.getForUpdate(contractId);
    if (row === null) throw new HttpError(404, "no such contract");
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

    const offer = await find();
    if (offer === undefined) throw new HttpError(409, "expired");
    if (offer.accepted) return await record(offer, false);

    // A failed earlier attempt: the copy cannot say yet what the game did, so no call.
    const attemptedAt = (await events.acceptBlockedAt([contractId])).get(contractId);
    if (attemptedAt !== undefined && isAcceptBlocked(attemptedAt, (await storeRead(() => clients.getCopyStatus())).lastReconciledAt)) {
      throw new HttpError(409, "outcome-pending");
    }
    if (expired(offer)) throw new HttpError(409, "expired");
    if (row.procurementMarket === null) throw new HttpError(409, "not-workable");
    if ((await knobs.getValues())["contract.taskWeight"] <= 0) throw new HttpError(409, "contracts-off");

    let failure: "unknown" | "refused";
    try {
      await clients.acceptContract(contractId, HAND_ACCEPT_TIMEOUT_MS);
      return await record(offer, true);
    } catch (err) {
      if (!(err instanceof UpstreamCallError)) throw err;
      logFailure("contract_hand_accept_error", err);
      failure = "unknown";
      if (err.kind === "rejected") {
        // The game refused: the copy is read once to tell an accept that landed anyway, an expiry, and a plain refusal apart.
        const again = await find().catch(() => "unreadable" as const);
        if (again === "unreadable") failure = "unknown";
        else if (again?.accepted === true) return await record(again, true);
        else if (again === undefined || expired(again)) throw new HttpError(409, "expired");
        else failure = "refused";
      }
    }
    // Committed with the row unchanged: this event is what keeps the next press from calling again.
    await events.append("contract_accept_blocked", { contractId, outcome: failure, actor, attemptedAt: clock.now().toISOString() });
    return { failure };
  });
  if ("failure" in outcome) {
    throw outcome.failure === "refused" ? new HttpError(409, "refused") : new HttpError(502, "outcome-unknown");
  }
  return outcome.answer;
}
