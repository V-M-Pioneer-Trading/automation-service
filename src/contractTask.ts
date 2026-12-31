import { otherGoods } from "./contractActions";
import { contractRoutine } from "./contractRoutine";
import type { ContractRecord } from "./contractRepo";
import type { ShipSnapshot } from "./gameClients";
import { loadRoutine } from "./routine";
import type { ContractPhase, ShipTask, TaskPhase } from "./shipTaskRepo";
import { idleTask } from "./shipTaskRepo";

export type { PurchaseGuard } from "./taskFsm";

/**
 * (CONTRACT_TRAVEL_TO_SELL → CONTRACT_SELL →) CONTRACT_TRAVEL_TO_MARKET → CONTRACT_PURCHASE → CONTRACT_TRAVEL_TO_DESTINATION
 *   → CONTRACT_DELIVER → CONTRACT_FULFILL → idle, as `contractRoutine` says it; the words are in `contractActions.ts`.
 *
 * Loaded once, at import: a bad routine refuses startup.
 */
export const advanceContractTask = loadRoutine("contract", contractRoutine);

/**
 * The phases from a *confirmed* purchase onward — the phase advances only once
 * the purchase call has returned. `tradeSymbol` cannot answer "is cargo
 * aboard?" for a contract the way it does for mining: it is set at assignment
 * time, before anything has been bought (meta#27), so the phase is the only
 * thing that says goods were acquired.
 *
 * The gap that leaves is meta#27's known one, not a new one: a purchase that
 * reached the game but whose response was lost leaves the row at
 * `CONTRACT_PURCHASE`, and the target can then be abandoned with cargo actually
 * aboard. Widening this list to cover it would strand the far commoner case —
 * a purchase that never happened — on a target it can never complete.
 *
 * `satisfies` is load-bearing: the `readonly TaskPhase[]` annotation alone
 * would accept `"SURVEY"` here.
 */
const CARGO_HELD_PHASES: readonly TaskPhase[] = [
  "CONTRACT_TRAVEL_TO_DESTINATION",
  "CONTRACT_DELIVER",
  "CONTRACT_FULFILL",
] satisfies readonly ContractPhase[];

/** See `miningCargoAtStake` for why each kind answers this itself. */
export const contractCargoAtStake = (task: ShipTask): boolean => CARGO_HELD_PHASES.includes(task.phase);

/**
 * The opening task for a contract the planner has chosen to work. With other goods aboard `ship` it sells those first
 * (meta#452).
 *
 * Four columns mean something different here than they do for mining, and this
 * is where that is decided: `tradeSymbol` is the deliverable rather than the
 * extracted good (which is why it cannot answer "is cargo aboard?" — see
 * `contractCargoAtStake`), `marketWaypoint` is where to buy rather than where
 * to sell, `destinationWaypoint` is where to deliver, and the phase starts at
 * the market leg.
 *
 * The scheduler still owns the transaction this is written inside — the task
 * and the contract's `assigned` status have to land together (meta#30) — but
 * not the shape of what is written.
 */
export const startContractTask = (task: ShipTask, contract: ContractRecord, ship?: ShipSnapshot): ShipTask => {
  // Nothing owed: only the fulfil is left, and it needs no room.
  const sells = contract.unitsRequired > 0 && ship !== undefined && otherGoods(ship, contract.tradeSymbol).length > 0;
  return {
    ...idleTask(task),
    taskKind: "contract",
    // A contract released after everything was delivered (meta#191: its ship was
    // taken by hand at CONTRACT_FULFILL) owes nothing but the fulfil call, and
    // the market leg would loop forever buying and delivering 0 units.
    // shortcut: the owed units are as of this tick's discovery read (meta#279), so a hand
    // delivery between that read and the claim still over-delivers. Upgrade: the
    // reconciled copy of contracts (meta#297).
    phase: contract.unitsRequired <= 0 ? "CONTRACT_FULFILL" : sells ? "CONTRACT_TRAVEL_TO_SELL" : "CONTRACT_TRAVEL_TO_MARKET",
    tradeSymbol: contract.tradeSymbol,
    // The selling legs keep their sell market here, and none is picked yet.
    marketWaypoint: sells ? null : contract.procurementMarket,
    contractId: contract.contractId,
    destinationWaypoint: contract.destinationWaypoint,
  };
};

/** Before anything is bought, and before there is room for it (meta#452). */
export const SELL_PHASES: ReadonlySet<TaskPhase> = new Set<ContractPhase>(["CONTRACT_TRAVEL_TO_SELL", "CONTRACT_SELL"]);
