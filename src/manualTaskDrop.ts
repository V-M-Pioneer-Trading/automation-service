import type { PoolClient } from "pg";
import type { Clock } from "./clock";
import { ContractRepo } from "./contractRepo";
import { EventLog } from "./eventLog";
import { idleTask, isIdle, ShipTaskRepo } from "./shipTaskRepo";

/**
 * Drops the task of a ship taken out of autopilot (meta#191: by the operator; meta#137: by the autopilot itself after sustained `denied`), on the
 * caller's transaction. The take route runs it after the flag and after the
 * tick in flight has settled, in every mode (meta#289); the first live tick
 * runs it as a backstop; the back route runs it before it clears the flag, so
 * a task left over from a take whose drop failed is never resumed.
 *
 * The row is read `FOR UPDATE` and must still be manual and not idle, so the
 * scheduler and a back racing it drop once between them: a second drop finds
 * the row idle and does nothing, and a contract is never released twice.
 * A contract task hands its contract back (`ContractRepo.release`). Cargo is
 * left where it is: it is the operator's ship now. Returns whether it dropped.
 */
export async function dropManualTask(client: PoolClient, clock: Clock, shipSymbol: string): Promise<boolean> {
  const tasks = new ShipTaskRepo(client, clock);
  const task = await tasks.getForUpdate(shipSymbol);
  if (task === null || !task.manual || isIdle(task)) return false;
  if (task.taskKind === "contract" && task.contractId !== null) {
    await new ContractRepo(client, clock).release(task.contractId, task.unitsDelivered);
  }
  await tasks.save(idleTask(task));
  // Not mining_/contract_/scout_: those prefixes are task progress to the
  // metrics and anomaly checks (TASK_EVENT_PREDICATE, fleetEvents.ts).
  await new EventLog(client, clock).append("manual_task_dropped", {
    shipSymbol,
    taskKind: task.taskKind,
    phase: task.phase,
    contractId: task.contractId,
    unitsDelivered: task.unitsDelivered,
  });
  return true;
}
