import { scoutRoutine } from "./builtInRoutines";
import { loadRoutine } from "./routine";
import type { ShipTask } from "./shipTaskRepo";
import { idleTask } from "./shipTaskRepo";

/**
 * SCOUT_TRAVEL → SCOUT_REFRESH → idle, as `scoutRoutine` says it.
 *
 * Fly to the target market, dock, and read its prices — SpaceTraders only
 * reports trade goods to a ship that is physically there, which is what makes
 * this a refresh rather than a cache read. The scout target rides in
 * `task.asteroidWaypoint`, the column every task kind uses for "where the
 * planner sent me". Loaded once, at import: a bad routine refuses startup.
 */
export const advanceScoutTask = loadRoutine("scout", scoutRoutine);

/**
 * Never. A scout docks, reads prices and leaves; it buys nothing and extracts
 * nothing, so there is never cargo to strand by abandoning its target.
 *
 * Worth stating rather than inheriting. The scheduler used to apply mining's
 * rule — `tradeSymbol !== null` — to every non-contract task, which gave the
 * right answer for a scout only because nothing sets that column on one. A
 * scout row that somehow carried a `tradeSymbol` would have been retried on the
 * same target forever, on the strength of cargo it cannot hold.
 *
 * Takes the task it ignores, so all three predicates share one shape.
 */
export const scoutCargoAtStake = (_task: ShipTask): boolean => false;

/**
 * The opening task for a ship the planner has sent to refresh a market.
 *
 * The target rides in `asteroidWaypoint` — the column every kind uses for
 * "where the planner sent me" — which is exactly the sort of per-kind meaning
 * that belongs next to the FSM reading it rather than in the scheduler.
 */
export const startScoutTask = (task: ShipTask, targetWaypoint: string): ShipTask => ({
  ...idleTask(task),
  taskKind: "scout",
  phase: "SCOUT_TRAVEL",
  asteroidWaypoint: targetWaypoint,
});
