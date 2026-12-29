import type { WaypointSummary } from "./gameClients";

export interface RouteWaypoint {
  symbol: string;
  x: number;
  y: number;
  /** Can the ship refuel to full here before its next leg? Only where FUEL is sold (refuelPoints.ts, meta#394). */
  hasFuelStation: boolean;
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

export const toRouteWaypoints = (waypoints: WaypointSummary[], refuelPoints: ReadonlySet<string>): RouteWaypoint[] =>
  waypoints.map((w) => ({ symbol: w.symbol, x: w.x, y: w.y, hasFuelStation: refuelPoints.has(w.symbol) }));

const legDistance = (a: RouteWaypoint, b: RouteWaypoint): number => Math.hypot(a.x - b.x, a.y - b.y);

/** The fuel the game charges for one hop: the rounded distance, at least 1. */
export const hopFuel = (distance: number): number => Math.max(1, Math.round(distance));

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

/**
 * The route through `targets` in order, each leg on what the one before leaves. The planner and travel both judge fuel
 * with this (meta#457), so what one offers the other can fly. Null: no such route.
 */
export function planTrip(waypoints: RouteWaypoint[], from: string, targets: string[], fuel: number, tank: number): TripPlan | null {
  const sellsFuelAt = new Set(waypoints.filter((w) => w.hasFuelStation).map((w) => w.symbol));
  const hops: RouteHop[] = [];
  let at = from;
  let aboard = fuel;
  let distance = 0;
  for (const target of targets) {
    const leg = fuelAwareRoute(waypoints, at, target, aboard, tank);
    if (leg === null) return null;
    hops.push(...leg.hops);
    distance += leg.distance;
    at = target;
    aboard = leg.fuelLeft;
  }
  let fuelNeeded = 0;
  for (const hop of hops) {
    fuelNeeded += hop.fuel;
    if (sellsFuelAt.has(hop.symbol)) break;
  }
  return { distance, nextHop: hops.at(0)?.symbol ?? null, fuelNeeded };
}
