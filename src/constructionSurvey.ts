/**
 * @file Gathers what `planConstruction` (meta#589) is asked with, from stored data and our own tables: the one place,
 * so that the evaluation, the press and the construction read ask it the same thing.
 */

import { cheapestOf, siteOf, type ConstructionRepo } from "./construction";
import type { ContractRecord } from "./contractRepo";
import type { MarketIntel } from "./marketIntelRepo";
import { claimedMarkets } from "./scoutTask";
import { planConstruction, type Plan, type PlanMaterial, type PlanShip } from "./constructionPlan";
import type { GameReads, ShipSnapshot } from "./gameClients";
import type { ConfirmedCycleState } from "./pauseState";
import type { DecisionContext, Planner } from "./planner";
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
  /** Whether the site refused this ship's last work there, so that it waits before the next (meta#457). */
  held?: (ship: ShipSnapshot) => boolean;
}

/** `open`: something is still to be had. Null: nothing can be said (the site is not read, no market is, or goods are on their way). */
export type SiteEnd = "complete" | "no-seller" | "open" | null;

export interface Survey {
  waypoint: string;
  plan: Plan;
  ended: SiteEnd;
}

/** Null in a system without a site. */
export async function surveyConstruction(input: SurveyInput): Promise<Survey | null> {
  const { clients, repo, context, fleet, rows, cycleState, scoreOf, held } = input;
  const gate = siteOf(context.waypoints);
  if (gate === undefined) return finishedSurvey(input);
  const waypoint = gate.symbol;
  const number = await repo.ships(context.systemSymbol);
  const { site } = await clients.getStoredConstruction(waypoint);
  const blocked = await repo.blocked(waypoint);
  const priced = [...context.rows.values()].filter((row) => (row.tradeGoods?.length ?? 0) > 0);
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
      taken: await repo.taken(waypoint, tradeSymbol),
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
          // A ship serving a contract holds no place: the site does not wait for its ship.
          ship.cargo.capacity > 0 && held?.(ship) !== true &&
          (task === undefined || (!task.manual && task.pinnedKind === null && task.taskKind !== "contract" && cycleState(task) === "none")),
        startable: idle,
        room: ship.cargo.capacity - ship.cargo.units,
        cargo: ship.cargo.units,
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
  const plan = planConstruction({ number, site: site === null ? null : { complete: site.isComplete, materials }, ships, money });
  return { waypoint, plan, ended: endOf() };

  function endOf(): SiteEnd {
    if (site === null) return null;
    const needed = materials.filter((m) => m.fulfilled < m.required);
    if (site.isComplete || needed.length === 0) return "complete";
    if (needed.some((m) => m.seller !== null)) return "open";
    return context.rows.size === 0 || ships.some((s) => s.member === "working") ? null : "no-seller";
  }
}

/**
 * navigation-service ends a waypoint's `isUnderConstruction` in the transaction that stores its site complete, so a
 * finished site is looked for at the system's jump gate. Asked only with a number set. Null: no finished site known.
 */
async function finishedSurvey({ clients, repo, context }: SurveyInput): Promise<Survey | null> {
  if ((await repo.ships(context.systemSymbol)) === 0) return null;
  for (const { symbol, type, isUnderConstruction } of context.waypoints) {
    if (type !== "JUMP_GATE" || isUnderConstruction !== false) continue;
    if ((await clients.getStoredConstruction(symbol)).site?.isComplete !== true) continue;
    return { waypoint: symbol, plan: planConstruction({ number: 0, site: null, ships: [], money: 0 }), ended: "complete" };
  }
  return null;
}

/**
 * The one rule of the proposals, the press and Live: a contract the planner picked is the ship's; else a site that
 * picked the ship goes before its other work.
 */
export const siteGoesBefore = (plannerKind: string | undefined): boolean => plannerKind !== "contract";

/**
 * The one way a site is asked, by the proposals, the construction read and Live, so that they cannot differ. The ships
 * are ranked by what the planner would earn with each, per hour, were it idle; one the planner holds off the site
 * (meta#457) is not picked.
 */
export async function surveySite(input: {
  clients: GameReads;
  repo: ConstructionRepo;
  planner: Planner;
  context: DecisionContext;
  fleet: readonly ShipSnapshot[];
  rows: ShipTask[];
  accepted: ContractRecord[];
  marketIntel: MarketIntel[];
  now: Date;
  cycleState: (task: ShipTask) => ConfirmedCycleState;
}): Promise<Survey | null> {
  const { clients, repo, planner, context, fleet, rows, accepted, marketIntel, now, cycleState } = input;
  const scoreOf = (ship: ShipSnapshot): number | null => {
    const asIdle = planner.evaluateShip({ ship, task: null, taskContract: null, context, accepted, marketIntel, claimedMarkets: claimedMarkets(rows, ship.symbol, fleet), now });
    const chosen = asIdle.proposal;
    return chosen === null ? null : (asIdle.options.find((o) => o.kind === chosen.kind && o.target === chosen.target)?.creditsPerHour ?? null);
  };
  const gate = siteOf(context.waypoints)?.symbol ?? "";
  return surveyConstruction({ clients, repo, context, fleet, rows, cycleState, scoreOf, held: (ship) => planner.isHeld(ship, gate, now) });
}
