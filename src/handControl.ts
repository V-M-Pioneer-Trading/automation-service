import type { AutopilotMode, AutopilotStatus } from "./autopilotState";

/** Whether an operator may act on a ship by hand, and why not when they may not. */
export interface HandControlVerdict {
  allowed: boolean;
  /** Null when allowed; else the sentence fleet-service and agent-service relay in their 409. */
  reason: string | null;
}

/**
 * The one copy of the hand-control rule (meta#191). fleet-service and
 * agent-service ask `GET .../autopilot/ships/{s}/hand-control` instead of
 * restating it: a hand action on a ship the live autopilot drives (armed, or
 * paused with its task waiting) would collide with the autopilot's own
 * orders. A manual ship is the operator's; disarmed, aborted and shadow
 * dispatch nothing, so nothing collides, except in a confirmed cycle (meta#484).
 */
export function handControlVerdict(
  shipSymbol: string,
  status: AutopilotStatus,
  mode: AutopilotMode | null,
  manual: boolean,
  /** A confirmed cycle of this ship is running (meta#484), so shadow drives it too. */
  runs = false
): HandControlVerdict {
  const locked = !manual && (mode === "live" || runs) && (status === "armed" || status === "paused");
  return {
    allowed: !locked,
    reason: locked ? `On autopilot (${status}, ${String(mode)}). Take manual control of ${shipSymbol} first.` : null,
  };
}
