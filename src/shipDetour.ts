/**
 * @file Which ship goes to a place where none of ours is (meta#511, meta#518): the next contract's faction waypoint and
 * the yard of a ship order are chosen by this one rule. A scout on its way there is awaited. Else the nearest scout, a
 * busy one after its stop; else the nearest idle ship with no pin or pinned to scouting. Never a manual ship, and a
 * working one is never sent: only its scout task may end first. Reads stores only, writes nothing.
 */
import type { ShipSnapshot, WaypointSummary } from "./gameClients";
import type { Planner } from "./planner";
import { cannotDo } from "./shipCapability";
import type { ShipTask } from "./shipTaskRepo";
import { isIdle } from "./shipTaskRepo";

export type DetourChoice =
  /** A scout task ends there already. `moves` false: it stands still (one Live left, in shadow). */
  | { kind: "heading"; shipSymbol: string; waypoint: string; moves: boolean }
  /** `busy`: it finishes its scout stop first, so nothing is written yet. */
  | { kind: "go"; shipSymbol: string; waypoint: string; busy: boolean };

export interface DetourQuestion {
  planner: Pick<Planner, "nearestScout">;
  ships: ShipSnapshot[];
  rowOf: ReadonlyMap<string, ShipTask>;
  waypoints: ReadonlyMap<string, WaypointSummary[]>;
  /** The places that would do. */
  targets: ReadonlySet<string>;
  /** Whether the scheduler drives this task. */
  moves: (row: ShipTask) => boolean;
  /** Whether a scout that stands still is still named (the next contract says who would have to go). */
  nameStanding: boolean;
  /** The ship chosen the last time, kept while it may still go. */
  remembered?: string | null;
  now: Date;
}

/** Where the scout task of this row ends, if it has one. */
export const scoutStopOf = (row: ShipTask | undefined): string | null => (row?.taskKind === "scout" && !isIdle(row) ? row.asteroidWaypoint : null);

/** A ship that does nothing but scout: pinned to it, or able neither to mine nor to work a contract. */
export const onlyScouts = (ship: ShipSnapshot, row: ShipTask | undefined): boolean =>
  row?.pinnedKind === "scout" || (cannotDo(ship, "mining") !== null && cannotDo(ship, "contract") !== null);

export async function chooseDetour(question: DetourQuestion): Promise<DetourChoice | null> {
  const { planner, ships, rowOf, waypoints, targets, moves, nameStanding, remembered, now } = question;
  const driven = ships.filter((s) => rowOf.get(s.symbol)?.manual !== true);

  // A scout that moves first: one that stands still must not hide it.
  const heading = driven.flatMap((s) => {
    const row = rowOf.get(s.symbol);
    const stop = scoutStopOf(row);
    return row === undefined || stop === null || !targets.has(stop) ? [] : [{ shipSymbol: s.symbol, waypoint: stop, moves: moves(row) }];
  });
  const awaited = heading.find((h) => h.moves) ?? (nameStanding ? heading.at(0) : undefined);
  if (awaited !== undefined) return { kind: "heading", ...awaited };

  const idle = (s: ShipSnapshot): boolean => {
    const row = rowOf.get(s.symbol);
    return row === undefined || isIdle(row);
  };
  const mayScout = driven.filter((s) => (rowOf.get(s.symbol)?.pinnedKind ?? "scout") === "scout");
  // A busy scout is judged from where its stop ends.
  const atStop = mayScout.flatMap((s) => {
    const row = rowOf.get(s.symbol);
    const stop = scoutStopOf(row);
    return row === undefined || stop === null || !moves(row) ? [] : [{ ...s, nav: { ...s.nav, waypointSymbol: stop } }];
  });
  const kept = mayScout.filter((s) => s.symbol === remembered && (idle(s) || atStop.some((b) => b.symbol === s.symbol)));
  const nearest = (of: ShipSnapshot[]) => planner.nearestScout(of, waypoints, targets, ships, now);

  const target =
    (await nearest(kept.map((s) => atStop.find((b) => b.symbol === s.symbol) ?? s))) ??
    (await nearest([...atStop, ...mayScout.filter((s) => idle(s) && onlyScouts(s, rowOf.get(s.symbol)))])) ??
    (await nearest(mayScout.filter(idle)));
  if (target === null) return null;
  return { kind: "go", ...target, busy: atStop.some((s) => s.symbol === target.shipSymbol) };
}
