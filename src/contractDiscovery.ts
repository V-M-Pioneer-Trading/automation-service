import type { ContractRecord, ContractRepo, ContractStatus } from "./contractRepo";
import type { EventLog } from "./eventLog";
import { acceptLabel, type Contract, type ShipSnapshot, type UnlabelledClients } from "./gameClients";
import { contextOf, type ContractEvaluation, type Planner } from "./planner";
import { isMarketplace, sellsFuel } from "./refuelPoints";
import type { GoneContract } from "./manualTaskDrop";
import { committedContractSpend, contractBreachesReserveFloor } from "./scoring";

/** A contract that is not in the copy or past its deadline can no longer be delivered. */
export const goneContract = (game: Contract | undefined, now: Date): GoneContract => {
  if (game === undefined) return "dead";
  if (game.fulfilled) return "fulfilled";
  return Date.parse(game.terms.deadline) > now.getTime() ? "live" : "dead";
};

/**
 * Discovers contracts not yet seen, evaluates each deterministically
 * (Planner.evaluateContract), and accepts or declines immediately — accepting
 * is the one real mutating call, so a contract's fate is decided in the same
 * pass it's first evaluated rather than left pending.
 *
 * Deliberately not a background scheduler (there was one in an earlier draft):
 * with a single ship that can only ever work one target at a time, evaluating
 * on its own timer raced the assignment — a fresh contract could still be
 * mid-evaluation when the ship locked in a mining target instead, even though
 * the contract would have scored higher. Called from the scheduler right
 * before every scoring decision instead, so "what's available to score" is
 * always caught up with "what SpaceTraders currently has on offer".
 */
export async function discoverAndEvaluateContracts(deps: {
  contracts: ContractRepo;
  events: EventLog;
  clients: UnlabelledClients;
  planner: Planner;
  ship: ShipSnapshot;
  now: Date;
  /** False once Pause, abort or shadow landed during the awaits: nothing more is accepted (meta#197). */
  isArmedLive: () => boolean;
  /** Called where markets are read live: what was read of their stored rows before is out of date. */
  onMarketsRead?: () => void;
}): Promise<void> {
  const { contracts, events, clients, planner, ship, now, isArmedLive, onMarketsRead } = deps;

  const [offered, known] = await Promise.all([clients.getContracts(), contracts.knownIds()]);

  // Hand deliveries and hand fulfilments (meta#279): from the read just made, no
  // further request. Before the early return, so it runs on every idle tick.
  const promoted = await contracts.refreshFromGame(offered);
  // A declined row the game shows accepted (meta#193): the heal of a crash, a timeout, the old Accept button, a standby replica.
  for (const contractId of promoted) {
    await events.append("contract_reconciled", { contractId, previousStatus: "declined", by: "operator", reason: "accepted in the game" });
  }

  // Contracts SpaceTraders already shows as accepted but this agent has no
  // local row for (meta#28): a prior run's acceptContract succeeded but the
  // following record write failed — accept and record are not atomic. They
  // are re-evaluated (for a real procurementMarket/cycleHours, so they're
  // assignable) and recorded as accepted without calling acceptContract
  // again; SpaceTraders already made that decision.
  const orphanedAccepted = offered.filter((c) => c.accepted && !c.fulfilled && !known.has(c.id));
  const unseen = offered.filter((c) => !c.accepted && !c.fulfilled && !known.has(c.id));
  if (orphanedAccepted.length === 0 && unseen.length === 0) return;

  // One context and one read of every market serve every evaluation below.
  // The fleet is read now, not the tick's: what a ship bought earlier in this tick is out of the balance and aboard
  // (meta#465). A stored copy read, no game call.
  const system = ship.nav.systemSymbol;
  const [waypoints, shared] = await Promise.all([clients.getSystemWaypoints(system), clients.getShips().then((fleet) => planner.loadShared(fleet))]);
  const marketplaces = waypoints.filter(isMarketplace);
  const markets = await Promise.all(marketplaces.map((w) => clients.getMarket(w.symbol)));
  onMarketsRead?.();
  // The refuel points come from these reads, not the stored rows: on a cold store this pass is what fills it, and a
  // decline is permanent (meta#394).
  const refuelPoints = new Set(marketplaces.filter((_, i) => sellsFuel(markets[i])).map((w) => w.symbol));
  // Every market was just read, so none is unread (meta#456).
  const context = contextOf(system, { waypoints, refuelPoints, unreadMarkets: new Set(), sites: new Map() }, shared);
  const evaluate = (contract: Contract) => planner.evaluateContract({ contract, ship, context, markets });

  for (const contract of orphanedAccepted) {
    const evaluation = evaluate(contract);
    await contracts.record(toRecord(contract, evaluation, "accepted"));
    await events.append("contract_reconciled", { contractId: contract.id, ...evaluation.detail });
  }

  // The reserve floor (meta#465) holds back what assigned contracts, and accepted ones nobody works yet, have still to
  // buy. An accepted row counts only while the game can still be delivered to it: the table keeps expired ones and
  // those of an earlier universe.
  const unworked = (await contracts.listAccepted()).filter(
    (row) => goneContract(offered.find((c) => c.id === row.contractId), now) === "live"
  );
  let committed =
    context.committedCredits +
    committedContractSpend(unworked.map((row) => ({ ...row, unitsToBuy: row.unitsRequired })));
  let credits = context.credits;

  const minProfitThreshold = context.knobs["contract.minProfitThreshold"];
  for (const contract of unseen) {
    // Pause starts nothing new, and accepting spends: contracts not reached stay unseen, evaluated again after Resume.
    if (!isArmedLive()) return;
    const evaluation = evaluate(contract);
    const profitable = evaluation.procurementMarket !== null && evaluation.expectedProfit > minProfitThreshold;
    const record = toRecord(contract, evaluation, "accepted");
    const { onAccepted } = contract.terms.payment;
    // The advance lands before anything is bought, so it counts toward the floor.
    const breaches =
      profitable &&
      contractBreachesReserveFloor({
        contract: record,
        currentCredits: credits + onAccepted - committed,
        reserveFloor: context.knobs["credit.reserveFloor"],
      });
    const accept = profitable && !breaches;
    await events.append("contract_evaluated", { accepted: accept, ...evaluation.detail, ...(breaches ? { reason: "reserve-floor" } : {}) });

    if (!accept) {
      await contracts.record({ ...record, status: "declined" });
      continue;
    }
    // Checked again right before the spend: the evaluation event above is an await a Pause can land in.
    if (!isArmedLive()) return;
    await clients.forWork(acceptLabel(contract.id)).acceptContract(contract.id);
    await contracts.record(record);
    committed += committedContractSpend([{ ...record, unitsToBuy: record.unitsRequired }]);
    credits += onAccepted;
    // The advance is real credits arriving now, so it is logged the same way the
    // balance is at fulfilment — see fleetEvents.ts. `expectedProfit` is the
    // planner's estimate and deliberately stays beside it rather than standing
    // in for it.
    await events.append("contract_accepted", {
      contractId: contract.id,
      expectedProfit: evaluation.expectedProfit,
      payment: onAccepted,
    });
  }
}

/** What's frozen about a contract once it's been decided. Tracks only the first deliverable — see README. */
function toRecord(contract: Contract, evaluation: ContractEvaluation, status: ContractStatus): ContractRecord {
  // `.at(0)`, unlike `[0]`, is typed as possibly absent, which an empty `deliver` list is.
  const deliverable = contract.terms.deliver.at(0);
  return {
    contractId: contract.id,
    tradeSymbol: deliverable?.tradeSymbol ?? "",
    destinationWaypoint: deliverable?.destinationSymbol ?? "",
    unitsRequired: deliverable !== undefined ? deliverable.unitsRequired - deliverable.unitsFulfilled : 0,
    totalPayment: contract.terms.payment.onAccepted + contract.terms.payment.onFulfilled,
    status,
    expectedProfit: evaluation.expectedProfit,
    cycleHours: evaluation.cycleHours,
    travelDistance: evaluation.travelDistance,
    procurementMarket: evaluation.procurementMarket,
    operatorAccepted: false,
  };
}
