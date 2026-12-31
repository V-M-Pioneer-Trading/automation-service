/**
 * @file Gathers what `planConstruction` (meta#589) is asked with, from stored data and our own tables: the one place,
 * so that the evaluation, the press and the construction read ask it the same thing.
 */

import { cheapestOf, siteOf, type ConstructionRepo } from "./construction";
import { planConstruction, type Plan, type PlanMaterial, type PlanShip } from "./constructionPlan";
import type { GameReads, ShipSnapshot } from "./gameClients";
import type { ConfirmedCycleState } from "./pauseState";
import type { DecisionContext } from "./planner";
import { floorCredits } from "./scoring";
import { isIdle, type ShipTask } from "./shipTaskRepo";
import { tripOutOf } from "./taskFsm";
import { tradeVolumeOf } from "./tradeBatch";
import { heldOf } from "./tradeNote";

export interface SurveyInput {
  clients: GameReads;
  repo: ConstructionRepo;
  /** The system's decision context, with the fleet's committed spend. */
  context: DecisionContext;
  /** Every ship of the copy. */
  fleet: readonly ShipSnapshot[];
  rows: readonly ShipTask[];
  cycleState: (task: ShipTask) => ConfirmedCycleState;
  /** What the planner would earn with a ship, per hour; unset, ships are not told apart by it. */
  scoreOf?: (ship: ShipSnapshot) => number | null;
}

export interface Survey {
  waypoint: string;
  plan: Plan;
}

/** Null in a system without a site. */
export async function surveyConstruction(input: SurveyInput): Promise<Survey | null> {
  const { clients, repo, context, fleet, rows, cycleState, scoreOf } = input;
  const gate = siteOf(context.waypoints);
  if (gate === undefined) return null;
  const waypoint = gate.symbol;
  const number = await repo.ships(context.systemSymbol);
  const { site } = await clients.getStoredConstruction(waypoint);
  const blocked = await repo.blocked(waypoint);
  const priced = [...context.rows.values()].filter((row) => (row.tradeGoods?.length ?? 0) > 0);
  /** The members whose cycle is under way. */
  const working = rows.filter((t) => t.constructionSite === waypoint && t.taskKind === "construction" && !t.manual && !isIdle(t));

  const materials: PlanMaterial[] = [];
  for (const { tradeSymbol, required, fulfilled } of site?.materials ?? []) {
    const offer = cheapestOf(priced, tradeSymbol);
    materials.push({
      tradeSymbol,
      required,
      fulfilled: Math.max(fulfilled, await repo.highest(waypoint, tradeSymbol)),
      blocked: (blocked.get(tradeSymbol)?.getTime() ?? -Infinity) >= Date.parse(site?.readAt ?? ""),
      seller:
        offer === undefined
          ? null
          : { ...offer, volume: tradeVolumeOf(context.rows.get(offer.waypoint) ?? null, tradeSymbol) },
      taken: working.filter((t) => t.tradeSymbol === tradeSymbol).reduce((sum, t) => sum + (t.constructionUnits ?? 0), 0),
    });
  }

  const taskOf = new Map(rows.map((t) => [t.shipSymbol, t]));
  const ships: PlanShip[] = fleet
    .filter((ship) => ship.nav.systemSymbol === context.systemSymbol)
    .map((ship) => {
      const task = taskOf.get(ship.symbol);
      const idle = task === undefined || isIdle(task);
      const member = task?.constructionSite !== waypoint || task.manual ? null : idle ? "idle" : task.taskKind === "construction" ? "working" : null;
      return {
        symbol: ship.symbol,
        member,
        eligible:
          ship.cargo.capacity > 0 && (task === undefined || (!task.manual && task.pinnedKind === null && cycleState(task) === "none")),
        startable: idle,
        room: ship.cargo.capacity - ship.cargo.units,
        aboard: (good) => heldOf(ship, good),
        score: scoreOf?.(ship) ?? null,
        reaches: (market) =>
          ship.fuel.capacity === 0 ||
          tripOutOf(ship)(
            context.routeWaypoints,
            ship.nav.waypointSymbol,
            market === null ? [waypoint] : [market, waypoint],
            ship.fuel.current,
            ship.fuel.capacity
          ) !== null,
      };
    });

  const money = floorCredits(context) - context.knobs["credit.reserveFloor"];
  return { waypoint, plan: planConstruction({ number, site: site === null ? null : { complete: site.isComplete, materials }, ships, money }) };
}
