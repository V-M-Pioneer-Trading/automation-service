import { decideHandWork } from "./contractHandWork";
import type { ContractRecord } from "./contractRepo";
import { UpstreamCallError, type Contract } from "./gameClients";
import { contractHold, roundTrips, tripsFor } from "./scoring";
import type { ContractPhase, ShipTask, TaskPhase } from "./shipTaskRepo";
import { idleTask } from "./shipTaskRepo";
import type {
  TaskContext,
  TickResult,
} from "./taskFsm";
import {
  backToTravel,
  dockIfNeeded,
  NoRouteError,
  plannedTrip,
  refuelIfNeeded,
  requireTarget,
  resolveWaitIfElapsed,
  travelTo,
  withPhase,
} from "./taskFsm";

/** What the scheduler knows about this step's purchase (meta#484). */
export interface PurchaseGuard {
  /** A confirmed cycle already sent its purchase and the row has not moved on: its outcome is unknown, nothing is bought again. */
  alreadySent?: boolean;
  /** Runs right before the purchase is sent; a throw sends nothing. */
  beforePurchase?: () => Promise<void>;
}

/**
 * CONTRACT_TRAVEL_TO_MARKET → CONTRACT_PURCHASE → CONTRACT_TRAVEL_TO_DESTINATION
 *   → CONTRACT_DELIVER → CONTRACT_FULFILL → idle
 *
 * Buys and delivers up to cargo capacity per round trip, looping back through
 * CONTRACT_TRAVEL_TO_MARKET while units are still owed. Only the contract's
 * first deliverable is worked — see README.
 */
export async function advanceContractTask(ctx: TaskContext & { contract: ContractRecord } & PurchaseGuard): Promise<TickResult | null> {
  const waiting = resolveWaitIfElapsed(ctx, "contract");
  if (waiting !== undefined) return waiting;

  const { contract } = ctx;
  switch (ctx.task.phase) {
    case "CONTRACT_TRAVEL_TO_MARKET": {
      const market = requireTarget(contract.procurementMarket, "procurementMarket");
      const destination = contract.destinationWaypoint;
      // What is aboard takes room in the first load, so it saves no trip here: the planner counts the same.
      const trips = tripsFor(contract.unitsRequired - ctx.task.unitsDelivered, contractHold(ctx.ship.cargo, contract.tradeSymbol));
      const onward = roundTrips(market, destination, trips).slice(1);
      return travelTo(ctx, market, "CONTRACT_PURCHASE", "contract", { onward, needed: [destination] });
    }
    case "CONTRACT_PURCHASE":
      return dispatchPurchase(ctx, contract);
    case "CONTRACT_TRAVEL_TO_DESTINATION": {
      const { procurementMarket, destinationWaypoint } = contract;
      const onward = procurementMarket === null ? [] : roundTrips(procurementMarket, destinationWaypoint, loadsToBuy(ctx, contract));
      return travelTo(ctx, destinationWaypoint, "CONTRACT_DELIVER", "contract", { onward, needed: [] });
    }
    case "CONTRACT_DELIVER":
      return dispatchDeliver(ctx, contract);
    case "CONTRACT_FULFILL":
      return dispatchFulfill(ctx, contract);
    default:
      throw new Error(`contract task cannot advance from phase ${ctx.task.phase}`);
  }
}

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

const heldUnits = (ctx: TaskContext, tradeSymbol: string): number =>
  ctx.ship.cargo.inventory.find((i) => i.symbol === tradeSymbol)?.units ?? 0;

/**
 * The loads still to buy after this delivery (meta#465): the delivery leg plans the refuel stops for all of them, so a
 * ship does not leave the last refuel point with only one trip's fuel.
 */
function loadsToBuy(ctx: TaskContext, contract: ContractRecord): number {
  const left = contract.unitsRequired - ctx.task.unitsDelivered - heldUnits(ctx, contract.tradeSymbol);
  return left <= 0 ? 0 : tripsFor(left, contractHold(ctx.ship.cargo, contract.tradeSymbol));
}

async function dispatchPurchase(ctx: TaskContext & PurchaseGuard, contract: ContractRecord): Promise<TickResult> {
  const { task, ship, clients} = ctx;
  if (ctx.alreadySent === true) {
    // Goods that did arrive are delivered. None aboard: nothing at all is sent, and the failure is counted on the slow
    // budget (`unavailable`), which leaves the copy time to reconcile before the cycle ends as failed.
    if (heldUnits(ctx, contract.tradeSymbol) === 0) {
      throw new UpstreamCallError("the outcome of this cycle's purchase is unknown; it is not sent again", "unavailable");
    }
    return {
      task: { ...withPhase(task, "CONTRACT_TRAVEL_TO_DESTINATION"), tradeSymbol: contract.tradeSymbol },
      event: "contract_purchase_skipped",
      detail: { shipSymbol: task.shipSymbol, reason: "this cycle already sent its purchase" },
    };
  }
  const docking = await dockIfNeeded(ctx, "contract");
  if (docking !== null) return docking;
  const { tradeSymbol } = contract;
  // Only the contract's own good counts toward what's owed; unrelated cargo
  // merely takes up room in the hold.
  const owed = contract.unitsRequired - task.unitsDelivered - heldUnits(ctx, tradeSymbol);
  const units = Math.min(owed, ship.cargo.capacity - ship.cargo.units);
  // Only a purchase has to be made at the market; with nothing to buy the step moves on from anywhere (meta#457).
  if (units > 0) {
    const elsewhere = await backToTravel(ctx, contract.procurementMarket, "CONTRACT_TRAVEL_TO_MARKET", "contract");
    if (elsewhere !== null) return elsewhere;
  }
  // Top up before the delivery leg, where the procurement market sells FUEL (meta#394).
  const refuel = await refuelIfNeeded(ctx, "contract");
  if (refuel !== null) return refuel;

  if (units <= 0) {
    return {
      task: { ...withPhase(task, "CONTRACT_TRAVEL_TO_DESTINATION"), tradeSymbol },
      event: "contract_purchase_skipped",
      detail: { shipSymbol: task.shipSymbol, reason: owed <= 0 ? "cargo already holds what's owed" : "cargo full" },
    };
  }
  // Buy only what this ship can fly to the delivery point in its own flight mode (meta#394), with a full tank too
  // (meta#490), or the goods are stuck aboard. A failed read throws as it is and asks again.
  try {
    await plannedTrip(ctx, [contract.destinationWaypoint]);
  } catch (err) {
    if (!(err instanceof NoRouteError)) throw err;
    const detail = { shipSymbol: task.shipSymbol, contractId: contract.contractId, destination: contract.destinationWaypoint };
    // Goods already aboard are neither added to nor given up: the contract stays, and the delivery leg is flown as far
    // as the game allows it (the operator can change the flight mode or take the ship).
    if (heldUnits(ctx, tradeSymbol) > 0) {
      return {
        task: { ...withPhase(task, "CONTRACT_TRAVEL_TO_DESTINATION"), tradeSymbol },
        event: "contract_purchase_skipped",
        detail: { ...detail, reason: "delivery out of range; keeping the goods aboard" },
      };
    }
    return { task, event: "delivery_out_of_range", detail, giveBack: true };
  }
  // The operator may have settled the contract by hand while the ship travelled (meta#353): one read of the stored
  // copy (no game call) before the only call that spends credits. An unreadable copy or a contract missing from it
  // says nothing, so the ship buys as before; only the read is guarded, so a bug in the rule stays loud.
  let game: Contract | undefined;
  try {
    game = (await clients.getContracts()).find((c) => c.id === contract.contractId);
  } catch {
    game = undefined;
  }
  const handWork = game === undefined ? null : decideHandWork(task, contract, game);
  if (handWork !== null) {
    return { task, event: "contract_hand_work", detail: { shipSymbol: task.shipSymbol, contractId: contract.contractId, kind: handWork.kind }, handWork };
  }
  await ctx.beforePurchase?.();
  const res = await clients.purchase(task.shipSymbol, tradeSymbol, units);
  return {
    task: { ...withPhase(task, "CONTRACT_TRAVEL_TO_DESTINATION"), tradeSymbol },
    event: "contract_purchase",
    detail: { shipSymbol: task.shipSymbol, tradeSymbol, units, totalPrice: res.data.transaction.totalPrice },
  };
}

async function dispatchDeliver(ctx: TaskContext, contract: ContractRecord): Promise<TickResult> {
  const { task, clients} = ctx;
  const docking = await dockIfNeeded(ctx, "contract");
  if (docking !== null) return docking;

  const { contractId, tradeSymbol, unitsRequired } = contract;
  const units = Math.min(heldUnits(ctx, tradeSymbol), unitsRequired - task.unitsDelivered);
  if (units <= 0) {
    // Cargo hold has none of the contract good (sold off-target, or a
    // different good was extracted) — dispatching deliver with 0 units would
    // either error or no-op forever. Send the ship back to buy the right good
    // instead of burning failure budget on a call that can never progress.
    return {
      // Nothing aboard (a lost answer or sold by hand): the next load is a new trip (meta#476).
      task: { ...withPhase(task, "CONTRACT_TRAVEL_TO_MARKET"), cycleId: null, cycleBeganAt: null },
      event: "contract_deliver_skipped",
      detail: { shipSymbol: task.shipSymbol, contractId, tradeSymbol, reason: "cargo hold has none of the contract good" },
    };
  }
  const elsewhere = await backToTravel(ctx, contract.destinationWaypoint, "CONTRACT_TRAVEL_TO_DESTINATION", "contract");
  if (elsewhere !== null) return elsewhere;
  await clients.deliverContract(contractId, task.shipSymbol, tradeSymbol, units);

  const unitsDelivered = task.unitsDelivered + units;
  const done = unitsDelivered >= unitsRequired;
  return {
    // A trip ends with its delivery; the last one goes on to the fulfil (meta#476).
    task: { ...withPhase(task, done ? "CONTRACT_FULFILL" : "CONTRACT_TRAVEL_TO_MARKET"), unitsDelivered, cycleId: done ? task.cycleId : null, cycleBeganAt: done ? task.cycleBeganAt : null },
    event: "contract_deliver",
    detail: { shipSymbol: task.shipSymbol, contractId, tradeSymbol, units, unitsDelivered, unitsRequired },
    // Every trip, the last one too: the fulfil cannot tell who delivered (meta#492).
    finished: true,
  };
}

async function dispatchFulfill(ctx: TaskContext, contract: ContractRecord): Promise<TickResult> {
  const { task, clients } = ctx;
  // The response carries the settled contract, so the balance is recorded from
  // what the game actually paid rather than from the evaluation's estimate.
  // `payment` is the key the earnings checks read
  // (see fleetEvents.ts) — without it a contract-running fleet reads as having
  // earned nothing at all.
  // Widened to what may really be missing: an empty response body parses to `undefined` (see `callJson`).
  const settled = (await clients.fulfillContract(contract.contractId)) as
    | { contract?: { terms?: { payment?: { onFulfilled?: number } } } }
    | undefined;
  // Idle hands the ship back to the planner on its very next tick — mining, or
  // the next accepted contract, whichever scores higher.
  return {
    task: idleTask(task),
    event: "contract_fulfilled",
    detail: {
      shipSymbol: task.shipSymbol,
      contractId: contract.contractId,
      payment: settled?.contract?.terms?.payment?.onFulfilled ?? 0,
    },
  };
}

/**
 * The opening task for a contract the planner has chosen to work.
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
export const startContractTask = (task: ShipTask, contract: ContractRecord): ShipTask => ({
  ...idleTask(task),
  taskKind: "contract",
  // A contract released after everything was delivered (meta#191: its ship was
  // taken by hand at CONTRACT_FULFILL) owes nothing but the fulfil call, and
  // the market leg would loop forever buying and delivering 0 units.
  // shortcut: the owed units are as of this tick's discovery read (meta#279), so a hand
  // delivery between that read and the claim still over-delivers. Upgrade: the
  // reconciled copy of contracts (meta#297).
  phase: contract.unitsRequired <= 0 ? "CONTRACT_FULFILL" : "CONTRACT_TRAVEL_TO_MARKET",
  tradeSymbol: contract.tradeSymbol,
  marketWaypoint: contract.procurementMarket,
  contractId: contract.contractId,
  destinationWaypoint: contract.destinationWaypoint,
});
