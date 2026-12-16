import type { ContractRecord } from "./contractRepo";
import type { Contract } from "./gameClients";
import type { ShipTask } from "./shipTaskRepo";

/**
 * What a refused deliver or fulfil on a contract task means when the stored copy of the game's contract (meta#297)
 * shows the operator already did the work by hand (meta#304). Pure and DB-free, like the FSMs: the scheduler reads
 * the copy on the failure path only and applies the outcome.
 *
 * Each outcome strictly changes the row or the task, so a retry never loops. `fulfilled` is terminal in the game,
 * so a stale copy can only be late, never wrongly early; the partial case only lowers.
 */
export type HandWork =
  | { kind: "fulfilled"; reason: string }
  | { kind: "delivered"; reason: string }
  | { kind: "partlyDelivered"; reason: string; unitsRequired: number };

export function decideHandWork(task: ShipTask, row: ContractRecord, game: Contract): HandWork | null {
  const deliver = task.phase === "CONTRACT_DELIVER";
  if (!deliver && task.phase !== "CONTRACT_FULFILL") return null;
  if (game.fulfilled) return { kind: "fulfilled", reason: "fulfilled in the game" };
  if (!deliver) return null;

  // `.at(0)`: an empty deliver list is possible, and says nothing.
  const first = game.terms.deliver.at(0);
  if (first === undefined) return null;
  const remaining = first.unitsRequired - first.unitsFulfilled;
  if (remaining <= 0) return { kind: "delivered", reason: "delivered in the game" };
  // The task counts its own deliveries inside `units_required`, so what is owed becomes own units plus the game's remainder.
  const owed = task.unitsDelivered + remaining;
  if (owed < row.unitsRequired) return { kind: "partlyDelivered", reason: "partly delivered in the game", unitsRequired: owed };
  return null;
}
