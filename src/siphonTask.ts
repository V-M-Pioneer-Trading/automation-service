import { loadRoutine } from "./routine";
import { siphonRoutine } from "./builtInRoutines";
import type { ShipTask } from "./shipTaskRepo";
import { idleTask } from "./shipTaskRepo";

/**
 * SIPHON_TRAVEL → SIPHON_EXTRACT → SIPHON_TRAVEL_TO_MARKET → SIPHON_SELL → (refuel) → idle, as `siphonRoutine` says
 * it (meta#515). Loaded once, at import: a bad routine refuses startup.
 */
export const advanceSiphonTask = loadRoutine("siphon", siphonRoutine);

/** As mining: `tradeSymbol` is set while gas is aboard that the task has not sold. */
export const siphonCargoAtStake = (task: ShipTask): boolean => task.tradeSymbol !== null;

/** The opening task for a ship sent to a gas giant, which sits in `asteroidWaypoint` as the field of a miner does. */
export const startSiphonTask = (task: ShipTask, gasGiant: string): ShipTask => ({
  ...idleTask(task),
  taskKind: "siphon",
  phase: "SIPHON_TRAVEL",
  asteroidWaypoint: gasGiant,
});
