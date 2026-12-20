import type { ContractRecord } from "./contractRepo";
import type { Contract } from "./gameClients";
import type { ShipTask } from "./shipTaskRepo";

/**
 * What the stored copy of the game's contract (meta#297) says about a contract task the operator already worked by
 * hand: for a deliver or fulfil the game refused (meta#304, read on the failure path), and for a purchase about to
 * be made (meta#353, one read right before the buy). Pure and DB-free, like the FSMs: the caller reads the copy and
 * the scheduler applies the outcome.
 *
 * Each outcome strictly changes the row or the task, so a retry never loops. `fulfilled` is terminal in the game,
 * so a stale copy can only be late, never wrongly early; the partial case only lowers.
 */
export type HandWork =
  | { kind: "fulfilled"; reason: string }
  | { kind: "delivered"; reason: string }
  | { kind: "partlyDelivered"; reason: string; unitsRequired: number };

export function decideHandWork(task: ShipTask, row: ContractRecord, game: Contract): HandWork | null {
  // Purchase and deliver ask the same question: what is still owed. Only fulfil has nothing left to lower.
  const deliver = task.phase === "CONTRACT_DELIVER" || task.phase === "CONTRACT_PURCHASE";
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
