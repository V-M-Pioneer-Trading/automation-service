import { miningRoutine } from "./miningRoutine";
import { loadRoutine } from "./routine";
import type { ShipTask } from "./shipTaskRepo";
import { idleTask } from "./shipTaskRepo";

export type { MiningContext } from "./miningActions";

/**
 * TRAVEL_TO_ASTEROID → SURVEY → EXTRACT → TRAVEL_TO_MARKET → SELL → (refuel) → idle, as `miningRoutine` says it; the
 * words are in `miningActions.ts`.
 *
 * The sell leg queries every in-system marketplace and picks the buyer that leaves the cycle the most per hour
 * (meta#393). A survey can yield several goods before cargo fills, so SELL sells whatever the current market buys and
 * then re-shops for a market that takes the rest, until the hold is empty. On completion the cycle's takings become one
 * mining observation and the ship hands itself back to the planner.
 *
 * Loaded once, at import: a bad routine refuses startup.
 */
export const advanceMiningTask = loadRoutine("mining", miningRoutine);

/**
 * Is there cargo aboard that this task has not disposed of?
 *
 * For mining it is `tradeSymbol`: set when a survey yields, cleared when the
 * hold empties at SELL. Abandoning a target with it set strands the ore — once
 * the task is idled there is no code path back to selling it.
 *
 * Each task kind answers this for itself because each means something different
 * by the same column, and the answer decides whether the scheduler may give up
 * on a target. `scheduler.ts` used to enumerate this file's and
 * `contractTask.ts`'s phase names inline, which is the scheduler reading the
 * tasks' internals to make a decision their modules are the authority on.
 */
export const miningCargoAtStake = (task: ShipTask): boolean => task.tradeSymbol !== null;

/**
 * The opening task for a ship the planner has sent to an asteroid field.
 *
 * Written here rather than in the scheduler, beside the routine that reads it and
 * the predicate that interprets it: `asteroidWaypoint` means "the field to
 * mine" only to this module, and a scheduler that fills it in is the author of
 * a meaning it does not own.
 *
 * Built on `idleTask`, which is what resets the cycle tallies — carrying a
 * previous cycle's revenue into a new one corrupts the observation written at
 * its end.
 */
export const startMiningTask = (task: ShipTask, asteroidWaypoint: string): ShipTask => ({
  ...idleTask(task),
  asteroidWaypoint,
});
