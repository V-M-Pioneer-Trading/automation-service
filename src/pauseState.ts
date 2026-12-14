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
 * Derived on every read from the stored row, the lifecycle state and the one
 * ship this scheduler dispatches: no stored column, no game call. It mirrors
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
  drivenShip: string
): PauseState | null {
  if (status !== "paused") return null;
  // A leftover row of another ship is never advanced; Pause and Resume mean nothing for it.
  if (task.shipSymbol !== drivenShip) return null;
  // The autopilot does not drive a manual ship; the read already carries `manual`.
  if (task.manual) return null;
  // Shadow never advances a row: paused-live comes back paused-shadow after a restart and nothing will finish.
  if (mode === "shadow") return "waiting";
  if (isIdle(task)) return "waiting";
  return hasPendingWait(task) ? "finishing" : "waiting";
}
