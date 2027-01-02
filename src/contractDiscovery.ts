import type { ContractRecord, ContractRepo, ContractStatus } from "./contractRepo";
import type { EventLog } from "./eventLog";
import { type Contract, type ShipSnapshot, type UnlabelledClients } from "./gameClients";
import { acceptLabel } from "./workLabel";
import { fliesStops } from "./taskFsm";
import { contextOf, type ContractEvaluation, type Planner } from "./planner";
import { isMarketplace, sellsFuel } from "./refuelPoints";
import { deliverableRows } from "./goneContract";
import { committedContractSpend, contractBreachesReserveFloor } from "./scoring";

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
  /** Called after markets were read live, also when a read fails: what was read of the stored rows before is out of date. */
  onMarketsRead?: () => void;
  /** A ship outside CRUISE left an offer for its mode, or is stuck: the pass is the next idle ship's (meta#545). */
  onPassedOn?: () => void;
}): Promise<void> {
  const { contracts, events, clients, planner, ship, now, isArmedLive, onMarketsRead, onPassedOn } = deps;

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
  const offers = offered.filter((c) => !c.accepted && !c.fulfilled && !known.has(c.id));
  // meta#545: an offer this ship has left is not judged again while nothing of the ship changed: no market read for it.
  const unseen = offers.filter((c) => !planner.hasLeft(ship, c.id, now));
  if (unseen.length < offers.length) onPassedOn?.();
  if (orphanedAccepted.length === 0 && unseen.length === 0) return;

  // One context and one read of every market serve every evaluation below.
  // The fleet is read now, not the tick's: what a ship bought earlier in this tick is out of the balance and aboard
  // (meta#465). A stored copy read, no game call.
  const system = ship.nav.systemSymbol;
  const [waypoints, shared] = await Promise.all([clients.getSystemWaypoints(system), clients.getShips().then((fleet) => planner.loadShared(fleet))]);
  const marketplaces = waypoints.filter(isMarketplace);
  // Stored rows first, at any age (meta#480), in one read of the system: only a market nobody has stored is read live.
  // A failed read ends the pass with no live read and no decision.
  const bySymbol = new Map((await clients.getStoredMarkets(system)).map((market) => [market.symbol, market]));
  const stored = marketplaces.map((w) => bySymbol.get(w.symbol) ?? null);
  const markets = await Promise.all(marketplaces.map(async (w, i) => stored[i] ?? (await clients.getFreshMarket(w.symbol)))).finally(() => {
    if (stored.includes(null)) onMarketsRead?.();
  });
  // The refuel points come from the markets in hand, the live reads included: on a cold store this pass is what fills
  // it, and a decline is permanent (meta#394). None is counted as unread (meta#456).
  const refuelPoints = new Set(marketplaces.filter((_, i) => sellsFuel(markets[i])).map((w) => w.symbol));
  const context = contextOf(system, { waypoints, refuelPoints, unreadMarkets: new Set(), rows: new Map(), sites: new Map() }, shared);
  const evaluate = (contract: Contract) => planner.evaluateContract({ contract, ship, context, markets });

  for (const contract of orphanedAccepted) {
    const evaluation = evaluate(contract);
    await contracts.record(toRecord(contract, evaluation, "accepted"));
    await events.append("contract_reconciled", { contractId: contract.id, ...evaluation.detail });
  }

  // A ship the live markets show cannot get away accepts nothing (meta#500): the offers stay unseen, for another ship or
  // a later pass.
  // A CRUISE ship ends the fleet's pass here, as before; outside it the next ship is asked (meta#545).
  if (planner.holdIfStuck(ship, context.routeWaypoints, now)) {
    if (!fliesStops(ship) && ship.fuel.capacity !== 0) onPassedOn?.();
    return;
  }

  // The reserve floor (meta#465) holds back what assigned contracts, and accepted ones nobody works yet, have still to
  // buy. An accepted row counts only while the game can still be delivered to it: the table keeps expired ones and
  // those of an earlier universe.
  // Nothing is held back for a contract that is put off (meta#607).
  const unworked = deliverableRows(await contracts.listUnworked(), offered, now).filter((row) => row.putOffAt === undefined);
  let committed =
    context.committedCredits +
    committedContractSpend(unworked.map((row) => ({ ...row, unitsToBuy: row.unitsRequired })));
  let credits = context.credits;

  const minProfitThreshold = context.knobs["contract.minProfitThreshold"];
  for (const contract of unseen) {
    // Pause starts nothing new, and accepting spends: contracts not reached stay unseen, evaluated again after Resume.
    if (!isArmedLive()) return;
    const evaluation = evaluate(contract);
    // Never one that would be put off at once (meta#607), however low the threshold.
    const profitable = evaluation.procurementMarket !== null && evaluation.expectedProfit > minProfitThreshold && evaluation.expectedProfit >= 0;
    const { ownMode } = evaluation;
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
    // meta#545: what this ship cannot fly, or not at a profit in its mode, is not declined: a flight mode is the ship's
    // state and a decline is permanent. The offer stays unseen, for another ship or a later pass.
    const notInThisMode =
      profitable &&
      !breaches &&
      ownMode !== undefined &&
      (ownMode === null ||
        ownMode.expectedProfit <= minProfitThreshold ||
        ownMode.expectedProfit < 0 ||
        contractBreachesReserveFloor({
          contract: { ...toRecord(contract, ownMode.evaluation, "accepted"), expectedProfit: ownMode.expectedProfit },
          currentCredits: credits + onAccepted - committed,
          reserveFloor: context.knobs["credit.reserveFloor"],
        }));
    if (notInThisMode) {
      onPassedOn?.();
      if (planner.leave(ship, contract.id, now)) {
        await events.append("contract_not_flyable", { shipSymbol: ship.symbol, contractId: contract.id, flightMode: ship.nav.flightMode });
      }
      continue;
    }
    const accept = profitable && !breaches;
    // A decline rests on the CRUISE baseline over every reachable market; an accept takes the market this ship can fly.
    const taken = accept && ownMode != null ? ownMode.evaluation : evaluation;
    await events.append("contract_evaluated", { accepted: accept, ...taken.detail, ...(breaches ? { reason: "reserve-floor" } : {}) });

    if (!accept) {
      await contracts.record({ ...record, status: "declined", ...(breaches ? { declineReason: "reserve-floor" as const } : {}) });
      continue;
    }
    // Checked again right before the spend: the evaluation event above is an await a Pause can land in.
    if (!isArmedLive()) return;
    const chosen = toRecord(contract, taken, "accepted");
    await clients.forWork(acceptLabel(chosen)).acceptContract(contract.id);
    await contracts.record(chosen);
    committed += committedContractSpend([{ ...chosen, unitsToBuy: chosen.unitsRequired }]);
    credits += onAccepted;
    // The advance is real credits arriving now, so it is logged the same way the
    // balance is at fulfilment — see fleetEvents.ts. `expectedProfit` is the
    // planner's estimate and deliberately stays beside it rather than standing
    // in for it.
    await events.append("contract_accepted", {
      contractId: contract.id,
      expectedProfit: taken.expectedProfit,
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
    onFulfilled: contract.terms.payment.onFulfilled,
    status,
    expectedProfit: evaluation.expectedProfit,
    cycleHours: evaluation.cycleHours,
    travelDistance: evaluation.travelDistance,
    procurementMarket: evaluation.procurementMarket,
    operatorAccepted: false,
  };
}
