import type { WaypointSummary } from "./gameClients";

export interface RouteWaypoint {
  symbol: string;
  x: number;
  y: number;
  /** Can the ship refuel to full here before its next leg? Only where FUEL is sold (refuelPoints.ts, meta#394). */
  hasFuelStation: boolean;
  /** A marketplace whose row nobody has read, or that could not be read: maybe an exit, never a refuel stop (meta#456). */
  mayHaveFuel?: boolean;
}

export interface RouteResult {
  distance: number;
  /** Fuel units the route burns: the distance for a ship with a tank, 0 for one without (meta#198). */
  fuelUsed: number;
  /** Fuel left on arrival: the first tank, or a full one after a stop, minus the last leg; 0 for a ship without a tank. */
  fuelLeft: number;
  /** The flights of the route in order, the first one first, each with what the game charges for it; none when already there. */
  hops: RouteHop[];
}

export interface RouteHop {
  symbol: string;
  fuel: number;
}

export const toRouteWaypoints = (
  waypoints: WaypointSummary[],
  refuelPoints: ReadonlySet<string>,
  unread: ReadonlySet<string> = new Set()
): RouteWaypoint[] =>
  waypoints.map((w) => ({
    symbol: w.symbol,
    x: w.x,
    y: w.y,
    hasFuelStation: refuelPoints.has(w.symbol),
    mayHaveFuel: unread.has(w.symbol),
  }));

const legDistance = (a: RouteWaypoint, b: RouteWaypoint): number => Math.hypot(a.x - b.x, a.y - b.y);

/** The fuel the game charges for one hop: the rounded distance, at least 1. */
export const hopFuel = (distance: number): number => Math.max(1, Math.round(distance));

/**
 * What one flight burns in `mode` (meta#545): CRUISE and STEALTH `units`, BURN twice that, DRIFT 1 however far. The one
 * formula: a flight's charge passes `hopFuel(distance)` (so BURN is at least 2), a price passes the distance itself.
 * The game's published rule: https://github.com/SpaceTradersAPI/api-docs/wiki/Travel-Fuel-and-Time
 */
export const legFuel = (mode: string | undefined, units: number): number => (mode === "DRIFT" ? 1 : (mode === "BURN" ? 2 : 1) * units);

const TIME_MULTIPLIER: Partial<Record<string, number>> = { DRIFT: 250, BURN: 12.5, STEALTH: 30 };

/**
 * What a trip of `distance` through `targets` burns in `mode` (meta#545), to be priced: DRIFT 1 for every flight, else
 * by the distance. Only CRUISE flies stops, where the distance is all that counts.
 */
export const tripFuel = (mode: string | undefined, from: string, targets: string[], distance: number): number =>
  mode === "DRIFT" ? targets.filter((target, i) => target !== (targets[i - 1] ?? from)).length : legFuel(mode, distance);

/** Seconds one flight of `distance` takes in `mode` with an engine of `speed`, by the same published rule. */
export const travelSeconds = (mode: string | undefined, distance: number, speed: number): number =>
  Math.round((hopFuel(distance) * (TIME_MULTIPLIER[mode ?? "CRUISE"] ?? 25)) / speed + 15);

/**
 * Shortest reachable path between two waypoints, respecting fuel.
 *
 * Worth knowing what this actually does, because the name oversells it: in
 * SpaceTraders every waypoint is directly reachable from every other, and legs
 * cost Euclidean distance. The triangle inequality therefore guarantees the
 * direct hop is always the *shortest* route — a detour is never cheaper. So
 * this search is really answering **"can the ship get there, and if it needs
 * refuelling stops, what do they cost?"** It only does interesting work when
 * the direct hop is out of fuel range.
 *
 * The two fuel constraints (a leg costs what the game charges, `hopFuel`; the
 * returned `distance` and `fuelUsed` stay unrounded):
 *  - a single leg costing more than the tank being flown on is infeasible;
 *  - a ship can only top up at a waypoint that sells fuel, so an
 *    intermediate stop must be one. The final destination is the one place
 *    it's fine to arrive dry.
 *
 * `initialFuel` and `tankCapacity` are separate because they genuinely differ:
 * the first leg flies on whatever is in the tank right now, but every leg after
 * a refuelling stop flies on a full one. Passing current fuel for both would
 * understate the ship's range for the entire rest of the route. An origin that
 * sells FUEL is left on a full tank, like every other stop.
 *
 * A tank of capacity 0 (a probe, meta#198) means the ship flies without fuel:
 * no range limit, no refuelling stop, nothing burnt. This is the one place
 * that rule lives; every planner route call goes through here.
 */
export function fuelAwareRoute(
  waypoints: RouteWaypoint[],
  fromSymbol: string,
  toSymbol: string,
  initialFuel: number,
  tankCapacity: number = initialFuel
): RouteResult | null {
  const bySymbol = new Map(waypoints.map((w) => [w.symbol, w]));
  const from = bySymbol.get(fromSymbol);
  const to = bySymbol.get(toSymbol);
  if (from === undefined || to === undefined) return null;
  const startFuel = from.hasFuelStation ? tankCapacity : initialFuel;
  if (fromSymbol === toSymbol) return { distance: 0, fuelUsed: 0, fuelLeft: tankCapacity === 0 ? 0 : startFuel, hops: [] };
  // The direct hop is always the shortest (see above), and a fuel-free ship can always fly it.
  if (tankCapacity === 0) return { distance: legDistance(from, to), fuelUsed: 0, fuelLeft: 0, hops: [{ symbol: toSymbol, fuel: 0 }] };

  const best = new Map<string, number>([[fromSymbol, 0]]);
  const left = new Map<string, number>(); // fuel on arrival by the best path so far
  const paths = new Map<string, RouteHop[]>(); // and that path's flights
  const settled = new Set<string>();

  for (;;) {
    let currentSymbol: string | null = null;
    let currentCost = Infinity;
    for (const [symbol, cost] of best) {
      if (!settled.has(symbol) && cost < currentCost) {
        currentCost = cost;
        currentSymbol = symbol;
      }
    }
    if (currentSymbol === null) return null; // exhausted the reachable set without finding the target

    if (currentSymbol === toSymbol) {
      return { distance: currentCost, fuelUsed: currentCost, fuelLeft: left.get(toSymbol) ?? 0, hops: paths.get(toSymbol) ?? [] };
    }
    settled.add(currentSymbol);

    const current = bySymbol.get(currentSymbol);
    // Unreachable: every key of `best` is a symbol taken from `bySymbol`. Fails as loudly as the old `!` read did.
    if (current === undefined) throw new Error(`routeCost: no waypoint ${currentSymbol}`);
    if (currentSymbol !== fromSymbol && !current.hasFuelStation) continue; // dead end: can't refuel to go further

    // Leaving the origin the ship flies on the fuel it has; leaving anywhere
    // else means it stopped to refuel first, so it leaves with a full tank.
    const rangeFromHere = currentSymbol === fromSymbol ? startFuel : tankCapacity;

    for (const candidate of waypoints) {
      if (settled.has(candidate.symbol)) continue;
      const distance = legDistance(current, candidate);
      const fuel = hopFuel(distance);
      if (fuel > rangeFromHere) continue; // out of range for a single leg
      const candidateCost = currentCost + distance;
      const known = best.get(candidate.symbol);
      if (known === undefined || candidateCost < known) {
        best.set(candidate.symbol, candidateCost);
        left.set(candidate.symbol, rangeFromHere - fuel);
        paths.set(candidate.symbol, [...(paths.get(currentSymbol) ?? []), { symbol: candidate.symbol, fuel }]);
      }
    }
  }
}

export interface TripPlan {
  /** Length of the whole trip, through every target. */
  distance: number;
  /** The waypoint to fly to next; null when there is nothing left to fly. */
  nextHop: string | null;
  /**
   * The fuel needed from here to the next refuel point of the trip, or to its end. More than is aboard means: refuel
   * here first (a route only ever needs that where FUEL is sold).
   */
  fuelNeeded: number;
}

type Leg = (from: string, to: string, fuel: number) => RouteResult | null;

/**
 * The way to `to` that arrives with the most fuel: over the reachable refuel point nearest to it, or the direct flight
 * where that leaves more (meta#465). The shortest way where `to` sells FUEL itself, since it then does not matter.
 */
function fullestRoute(
  waypoints: RouteWaypoint[],
  from: string,
  to: string,
  fuel: number,
  tank: number,
  maxLastHop: number = tank
): RouteResult | null {
  let best = fuelAwareRoute(waypoints, from, to, fuel, tank);
  if (tank === 0 || waypoints.some((w) => w.symbol === to && w.hasFuelStation)) return best;
  const target = waypoints.find((w) => w.symbol === to);
  if (target === undefined) return best;
  // The stops with one flight to the target, nearest first: the first one the ship reaches leaves the most fuel there,
  // so no stop further out needs a search (meta#465, this runs inside the public evaluation read).
  const stops = waypoints
    .filter((w) => w.hasFuelStation && w.symbol !== from && hopFuel(legDistance(w, target)) <= maxLastHop)
    .sort((a, b) => legDistance(a, target) - legDistance(b, target));
  for (const stop of stops) {
    const last = legDistance(stop, target);
    const fuelLeft = tank - hopFuel(last);
    if (best !== null && fuelLeft < best.fuelLeft) break;
    const out = fuelAwareRoute(waypoints, from, stop.symbol, fuel, tank);
    if (out === null) continue;
    const distance = out.distance + last;
    // Stops that charge the same last hop: the shorter way there.
    if (best === null || fuelLeft > best.fuelLeft || distance < best.distance) {
      best = { distance, fuelUsed: distance, fuelLeft, hops: [...out.hops, { symbol: to, fuel: hopFuel(last) }] };
    }
  }
  return best;
}

/** `route`, searched once per start, end and fuel: a sequence of many trips flies the same legs over and over. */
function remembered(route: Leg): Leg {
  const known = new Map<string, RouteResult | null>();
  return (from, to, fuel) => {
    const key = `${from}\n${to}\n${String(fuel)}`;
    let leg = known.get(key);
    if (leg === undefined) {
      leg = route(from, to, fuel);
      known.set(key, leg);
    }
    return leg;
  };
}

/** `targets` in order, each leg on what the one before leaves; every leg but the last by `onTheWay`. */
function walk(from: string, targets: string[], fuel: number, onTheWay: Leg, last: Leg): { distance: number; hops: RouteHop[] } | null {
  const hops: RouteHop[] = [];
  let at = from;
  let aboard = fuel;
  let distance = 0;
  for (const [i, target] of targets.entries()) {
    const leg = (i === targets.length - 1 ? last : onTheWay)(at, target, aboard);
    if (leg === null) return null;
    for (const hop of leg.hops) hops.push(hop);
    distance += leg.distance;
    at = target;
    aboard = leg.fuelLeft;
  }
  return { distance, hops };
}

/**
 * The route through `targets` in order, each leg on what the one before leaves. The planner and travel both judge fuel
 * with this (meta#457), so what one offers the other can fly. The shortest legs first; where they run dry, legs that
 * arrive with the most fuel (meta#465). Null: no such route.
 */
export function planTrip(waypoints: RouteWaypoint[], from: string, targets: string[], fuel: number, tank: number): TripPlan | null {
  const shortest = remembered((a, b, aboard) => fuelAwareRoute(waypoints, a, b, aboard, tank));
  const route =
    walk(from, targets, fuel, shortest, shortest) ??
    walk(from, targets, fuel, remembered((a, b, aboard) => fullestRoute(waypoints, a, b, aboard, tank)), shortest);
  if (route === null) return null;
  const { hops, distance } = route;
  return { distance, nextHop: hops.at(0)?.symbol ?? null, fuelNeeded: fuelToRefuel(waypoints, hops) };
}

/*
 * meta#490: only CRUISE plans refuel stops (`fliesStops`). In every other mode the ship flies each leg straight, on what
 * is aboard, and is full again only where FUEL is sold (`hasFuelStation`), where travel refuels it (meta#545).
 */

/** The one straight flight to `to`, or null. */
export function straightRoute(mode: string | undefined, waypoints: RouteWaypoint[], from: string, to: string, fuel: number, tank: number): RouteResult | null {
  const origin = waypoints.find((w) => w.symbol === from);
  const target = waypoints.find((w) => w.symbol === to);
  if (origin === undefined || target === undefined) return null;
  const aboard = origin.hasFuelStation ? tank : fuel;
  if (from === to) return { distance: 0, fuelUsed: 0, fuelLeft: aboard, hops: [] };
  const distance = legDistance(origin, target);
  const burnt = tank === 0 ? 0 : legFuel(mode, hopFuel(distance));
  const fuelUsed = tank === 0 ? 0 : legFuel(mode, distance);
  return burnt > aboard ? null : { distance, fuelUsed, fuelLeft: aboard - burnt, hops: [{ symbol: to, fuel: burnt }] };
}

/** `planTrip` for a ship that flies straight in `mode`: `targets` one flight after the other. */
export const straightTrip =
  (mode: string | undefined): typeof planTrip =>
  (waypoints, from, targets, fuel, tank) => {
    const leg: Leg = (a, b, aboard) => straightRoute(mode, waypoints, a, b, aboard, tank);
    const route = walk(from, targets, fuel, leg, leg);
    if (route === null) return null;
    const { distance, hops } = route;
    return { distance, nextHop: hops.at(0)?.symbol ?? null, fuelNeeded: fuelToRefuel(waypoints, hops) };
  };

/** `planTripOut` for a ship that flies straight in `mode` (meta#545). */
export const straightTripOut =
  (mode: string | undefined): typeof planTrip =>
  (waypoints, from, targets, fuel, tank) =>
    withExit(straightTrip(mode), mode, waypoints, from, targets, fuel, tank);

/** `trip` through `targets` and on to an exit; `distance` leaves that flight out, `fuelNeeded` counts it. */
function withExit(
  trip: typeof planTrip,
  mode: string | undefined,
  waypoints: RouteWaypoint[],
  from: string,
  targets: string[],
  fuel: number,
  tank: number
): TripPlan | null {
  const last = waypoints.find((w) => w.symbol === targets.at(-1));
  if (last === undefined) return null;
  if (tank === 0) return trip(waypoints, from, targets, fuel, tank);
  for (const exit of exitsFrom(waypoints, last, mode)) {
    if (exit.fuel === 0) return trip(waypoints, from, targets, fuel, tank);
    const out = trip(waypoints, from, [...targets, exit.symbol], fuel, tank);
    // The exit is one flight from the last target, so that flight is all it added.
    if (out !== null) return { ...out, distance: out.distance - exit.distance };
  }
  return null;
}

/** The fuel `hops` burn up to and into the first refuel point, or to their end. */
function fuelToRefuel(waypoints: RouteWaypoint[], hops: RouteHop[]): number {
  const sellsFuelAt = new Set(waypoints.filter((w) => w.hasFuelStation).map((w) => w.symbol));
  let fuel = 0;
  for (const hop of hops) {
    fuel += hop.fuel;
    if (sellsFuelAt.has(hop.symbol)) break;
  }
  return fuel;
}

/*
 * meta#456, "can leave": after its last target a ship can still fly to an exit, a waypoint that sells FUEL (the target
 * itself counts), on the fuel it then has. One flight is enough to look at: a stop in between would be an exit itself.
 */

/** The exits to try after `target`: the nearest known one, then the nearest unread marketplace. Fuel 0: `target` itself. */
function exitsFrom(waypoints: RouteWaypoint[], target: RouteWaypoint, mode?: string): (RouteHop & { distance: number })[] {
  const nearest = (candidates: RouteWaypoint[]) =>
    candidates
      .map((w) => {
        const distance = legDistance(target, w);
        return { symbol: w.symbol, distance, fuel: w.symbol === target.symbol ? 0 : legFuel(mode, hopFuel(distance)) };
      })
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 1);
  return [...nearest(waypoints.filter((w) => w.hasFuelStation)), ...nearest(waypoints.filter((w) => w.mayHaveFuel))];
}

/** Why a target is not offered: no route there, or none that leaves an exit in range afterwards. */
export type NoRoute = "unreachable" | "no-way-out";

/**
 * The route to one target that the ship can leave again: the shortest where that arrives with enough, else over a better
 * last stop. A direct search, not `planTrip` with the exit appended: every idle ship asks this for every target on
 * every tick. The route does not include the exit flight; `fuelNeeded` does. A ship without a tank needs no exit.
 */
export function routeOut(
  waypoints: RouteWaypoint[],
  from: string,
  to: string,
  fuel: number,
  tank: number
): { route: RouteResult; fuelNeeded: number } | NoRoute {
  const route = fuelAwareRoute(waypoints, from, to, fuel, tank);
  const target = waypoints.find((w) => w.symbol === to);
  if (route === null || target === undefined) return "unreachable";
  if (tank === 0) return { route, fuelNeeded: 0 };
  // The known exit first, over a better last stop if need be: an unread market may sell no FUEL.
  for (const exit of exitsFrom(waypoints, target)) {
    const leaves =
      route.fuelLeft >= exit.fuel ? route : fullestRoute(waypoints, from, to, fuel, tank, tank - exit.fuel);
    if (leaves !== null && leaves.fuelLeft >= exit.fuel) {
      const hops = exit.fuel === 0 ? leaves.hops : [...leaves.hops, exit];
      return { route: leaves, fuelNeeded: fuelToRefuel(waypoints, hops) };
    }
  }
  return "no-way-out";
}

/**
 * `planTrip` through `targets` that the ship can leave from the last one; `distance` leaves the exit flight out and
 * `fuelNeeded` counts it. Null: no such trip. One target is `routeOut`, so the planner and travel judge it alike.
 */
export function planTripOut(waypoints: RouteWaypoint[], from: string, targets: string[], fuel: number, tank: number): TripPlan | null {
  const last = waypoints.find((w) => w.symbol === targets.at(-1));
  if (last === undefined) return null;
  if (targets.length === 1) {
    const out = routeOut(waypoints, from, last.symbol, fuel, tank);
    if (typeof out === "string") return null;
    return { distance: out.route.distance, nextHop: out.route.hops.at(0)?.symbol ?? null, fuelNeeded: out.fuelNeeded };
  }
  return withExit(planTrip, "CRUISE", waypoints, from, targets, fuel, tank);
}

/**
 * Can the ship go on from `at` with `fuel` in its `mode`: is any exit one flight away? False: it cannot get away from
 * there (meta#456, meta#545).
 */
export function exitInReach(waypoints: RouteWaypoint[], at: string, fuel: number, mode?: string): boolean {
  const here = waypoints.find((w) => w.symbol === at);
  if (here === undefined) return false;
  return waypoints.some((w) => (w.hasFuelStation || w.mayHaveFuel) && (w.symbol === at || legFuel(mode, hopFuel(legDistance(here, w))) <= fuel));
}
