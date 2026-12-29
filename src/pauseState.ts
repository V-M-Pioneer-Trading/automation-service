import type { AutopilotMode, AutopilotStatus } from "./autopilotState";
import { hasPendingWait, isIdle, type ShipTask } from "./shipTaskRepo";

/**
 * What a paused ship is doing about its step (meta#197): `finishing` has a wait
 * the scheduler will still resolve, `waiting` starts and resolves nothing until
 * Resume. On the wire the field is optional in the OpenAPI schema (generated
 * consumer types must not break) but always sent; `null` means not applicable.
 */
export type PauseState = "finishing" | "waiting";

/**
 * Derived on every read from the stored row and the lifecycle state: no stored
 * column, no game call. Every non-manual row of a ship in the scheduler's last successful fleet read is driven
 * (meta#198: the scheduler walks every ship of the copy); a row of a ship absent from it reads `null`, as no tick
 * advances it. `fleet` is that read's symbols, held in memory (no read at request time); `null` before any fleet read
 * has succeeded (boot, a standby replica), when every non-manual row counts as driven. It mirrors
 * the scheduler tick under Pause, using the same predicates (`isIdle`,
 * `hasPendingWait`), so the read and the tick cannot drift.
 *
 * A row whose wait already elapsed reads `finishing` until the next tick
 * resolves it: correct, the tick still has one action to land. A ship in
 * transit with no recorded wait reads `waiting`: the tick resumes it on Resume.
 */
export function pauseStateOf(
  task: ShipTask,
  status: AutopilotStatus,
  mode: AutopilotMode | null,
  fleet: ReadonlySet<string> | null = null,
  runs = false
): PauseState | null {
  if (status !== "paused") return null;
  // The autopilot does not drive a manual ship; the read already carries `manual`.
  if (task.manual) return null;
  // Nor a ship the last fleet read did not list: a leftover row no tick advances.
  if (fleet !== null && !fleet.has(task.shipSymbol)) return null;
  // Shadow advances only a running confirmed cycle (meta#484): paused-live comes back paused-shadow after a restart
  // and nothing will finish.
  if (mode === "shadow" && !runs) return "waiting";
  if (isIdle(task)) return "waiting";
  return hasPendingWait(task) ? "finishing" : "waiting";
}

/** A task in shadow: `running` in a confirmed cycle, `interrupted` (kept, nothing is sent until a new press), or neither. */
export type ConfirmedCycleState = "running" | "interrupted" | "none";

/** `none` for a ship with no task, a manual one and one Live has; a task left by Live in shadow reads `interrupted`. */
export function confirmedCycleOf(task: ShipTask, mode: AutopilotMode | null, runs: boolean): ConfirmedCycleState {
  if (task.manual || isIdle(task) || mode === "live") return "none";
  return runs ? "running" : "interrupted";
}
