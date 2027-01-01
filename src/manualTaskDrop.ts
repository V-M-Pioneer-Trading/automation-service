import type { Pool, PoolClient } from "pg";
import type { Clock } from "./clock";
import { endConfirmedCycle } from "./confirmedCycles";
import { ContractRepo } from "./contractRepo";
import { EventLog } from "./eventLog";
import { idleTask, isIdle, ShipTaskRepo, type ShipTask } from "./shipTaskRepo";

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
  const task = await new ShipTaskRepo(client, clock).getForUpdate(shipSymbol);
  if (task === null || !task.manual || isIdle(task)) return false;
  if (task.taskKind === "contract" && task.contractId !== null) {
    await new ContractRepo(client, clock).release(task.contractId, task.unitsDelivered);
  }
  await endConfirmedCycle(client, clock, shipSymbol, "taken");
  await endTask(client, clock, task, "manual_task_dropped");
  return true;
}

/** What the stored copy says about the contract of a gone ship's task: still deliverable, done, or neither (expired, missing). */
export type GoneContract = "live" | "fulfilled" | "dead";

/**
 * Drops the task of a ship that left agent-service's stored ship list (meta#372), on the caller's transaction, and
 * the same way as `dropManualTask`: row locked, contract after it, one event, idempotent. A live contract is offered
 * again; a fulfilled one is recorded so; a dead one stays `assigned`, so it is never offered (the game would refuse
 * the delivery of the goods bought for it). The row's manual flag and pin stay. `contract` is null for a task that
 * is not a contract task.
 */
export async function dropGoneShipTask(client: PoolClient, clock: Clock, shipSymbol: string, contract: GoneContract | null): Promise<void> {
  const task = await new ShipTaskRepo(client, clock).getForUpdate(shipSymbol);
  if (task === null || isIdle(task)) return;
  if (task.taskKind === "contract" && task.contractId !== null) {
    const contracts = new ContractRepo(client, clock);
    if (contract === "live") await contracts.release(task.contractId, task.unitsDelivered);
    if (contract === "fulfilled") await contracts.settleAssigned(task.contractId);
  }
  await endConfirmedCycle(client, clock, shipSymbol, "ship-gone");
  await endTask(client, clock, task, "gone_ship_task_dropped", { contractReleased: contract === "live" });
}

/**
 * After a universe reset (meta#634) every task is one of the universe that is gone: the ships keep their symbols, but
 * their holds are empty and the task's markets, sites and contract no longer exist. Each ends the way a gone ship's does,
 * and what waited on an old trade (its note, its purchase mark) goes too. Contract rows are left: an old one is not in
 * the stored copy, so it is neither offered nor counted. One transaction, once per reset (`universe_reset.tasks_due`).
 */
export async function dropOldUniverseTasks(client: PoolClient, clock: Clock): Promise<void> {
  const { rows } = await client.query<{ tasks_due: boolean }>("SELECT tasks_due FROM universe_reset WHERE id = 1 FOR UPDATE");
  if (rows.at(0)?.tasks_due !== true) return;
  const repo = new ShipTaskRepo(client, clock);
  for (const { shipSymbol } of await repo.listAll()) {
    const task = await repo.getForUpdate(shipSymbol);
    if (task === null || isIdle(task)) continue;
    await endConfirmedCycle(client, clock, shipSymbol, "universe-reset");
    await endTask(client, clock, task, "universe_reset_task_dropped");
  }
  await client.query("UPDATE ship_task SET trade_note = NULL, bought_cycle = NULL WHERE trade_note IS NOT NULL OR bought_cycle IS NOT NULL");
  await client.query("UPDATE universe_reset SET tasks_due = false WHERE id = 1");
}

/** Whether a reset has been seen whose tasks are not ended yet (meta#634): the tasks on the rows are then the old universe's. */
export async function oldTasksDue(pool: Pool): Promise<boolean> {
  const { rows } = await pool.query("SELECT 1 FROM universe_reset WHERE id = 1 AND tasks_due");
  return rows.length > 0;
}

/** Idles the row and logs `event`, on the transaction that holds the row's lock. */
async function endTask(client: PoolClient, clock: Clock, task: ShipTask, event: string, extra: Record<string, unknown> = {}): Promise<void> {
  await new ShipTaskRepo(client, clock).save(idleTask(task));
  // Not mining_/contract_/scout_: those prefixes are task progress to the
  // anomaly checks (TASK_EVENT_PREDICATE, fleetEvents.ts).
  await new EventLog(client, clock).append(event, {
    shipSymbol: task.shipSymbol,
    taskKind: task.taskKind,
    phase: task.phase,
    contractId: task.contractId,
    unitsDelivered: task.unitsDelivered,
    ...extra,
  });
}
