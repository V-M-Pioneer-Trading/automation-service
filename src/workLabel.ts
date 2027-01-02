/**
 * @file What an action was for (meta#476) and the route of that work (meta#492): the one place that names both.
 * agent-service stores them with the ledger entry and never interprets them.
 */

import type { ContractRecord } from "./contractRepo";
import type { WorkLabel } from "./gameClients";
import type { ShipTask } from "./shipTaskRepo";

/** agent-service's rule for a part of the route; a value that breaks it is a 400 before any game call. */
const PART = /^[\x20-\x7e]{1,64}$/;

/** Null leaves the header out: a part must never stop the action it describes. */
const part = (text: string | null): string | null => {
  const trimmed = text?.trim() ?? "";
  return PART.test(trimmed) ? trimmed : null;
};

const route = (from: string | null, to: string | null, good: string | null) => ({ from: part(from), to: part(to), good: part(good) });

const systemOf = (waypoint: string | null): string | null => waypoint?.split("-").slice(0, 2).join("-") ?? null;

/** The label of everything a task's step sends. */
export function labelOf(task: ShipTask & { cycleId: string }): WorkLabel {
  const work = { kind: task.taskKind, cycle: task.cycleId, contract: task.contractId };
  // No default: a new kind does not compile until it names its route.
  switch (task.taskKind) {
    case "mining":
    case "siphon":
      return { ...work, ...route(task.asteroidWaypoint, task.marketWaypoint, null) };
    case "contract":
      return { ...work, ...route(task.marketWaypoint, task.destinationWaypoint, task.tradeSymbol) };
    case "construction":
    case "trade":
      return { ...work, ...route(task.marketWaypoint, task.destinationWaypoint, task.tradeSymbol) };
    case "scout":
      return { ...work, ...route(systemOf(task.asteroidWaypoint), null, null) };
  }
}

/** A purchase of a ship is one send with no task (meta#518): one cycle per order. */
export const purchaseLabel = (stamp: number): WorkLabel => ({ kind: "ship", cycle: `buy-${String(stamp)}`, contract: null, ...route(null, null, null) });

/** A negotiation is one send with no task and no contract yet (meta#511): one cycle per request. */
export const negotiateLabel = (stamp: number): WorkLabel => ({ kind: "contract", cycle: `negotiate-${String(stamp)}`, contract: null, ...route(null, null, null) });

/** An accept is one send and has no ship task yet, so its cycle follows from the contract: the same after a restart. */
export const acceptLabel = (contract: ContractRecord): WorkLabel => ({
  kind: "contract",
  cycle: `accept-${contract.contractId}`,
  contract: contract.contractId,
  ...route(contract.procurementMarket, contract.destinationWaypoint, contract.tradeSymbol),
});
