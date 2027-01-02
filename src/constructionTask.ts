/**
 * @file A ship's work on a construction site (meta#589): buy one material at one seller, fly there, supply it. A press
 * starts it in Shadow. The steps are `constructionRoutine`, the words are in `constructionActions.ts`.
 */

import { releaseReason, release } from "./constructionActions";
import { constructionRoutine } from "./constructionRoutine";
import { loadRoutine, type RoutineContext } from "./routine";
import type { ShipSnapshot } from "./gameClients";
import type { ShipTask, TaskPhase } from "./shipTaskRepo";
import { idleTask } from "./shipTaskRepo";
import type { TickResult } from "./taskFsm";
import { heldOf } from "./tradeNote";

/** Loaded once, at import: a bad routine refuses startup. */
const routine = loadRoutine("construction", constructionRoutine);

/**
 * One step. Between two steps the ship is first asked whether it still has a reason to go on (`releaseReason`, stored
 * data only): a flight under way is never turned round, the check comes where it lands.
 */
export async function advanceConstructionTask(ctx: RoutineContext<"construction">): Promise<TickResult | null> {
  if (ctx.task.waitingUntil !== null || ctx.ship.nav.status === "IN_TRANSIT") return routine(ctx);
  const reason = await releaseReason(ctx);
  return reason === null ? routine(ctx) : release(ctx, reason);
}

export interface ConstructionOrder {
  site: string;
  tradeSymbol: string;
  /** Null where nothing is to be bought and no seller is known. */
  market: string | null;
  /** Units this cycle means to bring. */
  units: number;
  price: number;
}

/** The opening task of one cycle. With the material already aboard it goes straight to the site. */
export function startConstructionTask(task: ShipTask, order: ConstructionOrder, ship?: ShipSnapshot): ShipTask {
  const aboard = ship === undefined ? 0 : heldOf(ship, order.tradeSymbol);
  return {
    ...idleTask(task),
    taskKind: "construction",
    phase: aboard > 0 ? "CONSTRUCTION_TRAVEL_TO_SITE" : "CONSTRUCTION_TRAVEL_TO_MARKET",
    tradeSymbol: order.tradeSymbol,
    marketWaypoint: order.market,
    // The target of the task, as every kind names it: what `isIdle` and the confirmed cycles read.
    asteroidWaypoint: order.site,
    destinationWaypoint: order.site,
    constructionSite: order.site,
    constructionUnits: order.units,
    constructionPrice: order.price,
  };
}

/** Goods bought and not yet given up: the target is not abandoned. */
const CARGO_HELD_PHASES: readonly TaskPhase[] = ["CONSTRUCTION_TRAVEL_TO_SITE", "CONSTRUCTION_SUPPLY"];

/** A split load counts as aboard once a price was paid. */
export const constructionCargoAtStake = (task: ShipTask): boolean => CARGO_HELD_PHASES.includes(task.phase) || task.paidUnitPrice != null;
