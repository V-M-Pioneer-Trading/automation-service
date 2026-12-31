/**
 * The figures of "never buy at a loss" (meta#607): the one result, and the markets judged by it. Pure. The planner
 * prices an offer and a ship's trip with the same two functions, so the two cannot disagree. Nothing acts on
 * `judgeMarkets` yet.
 */

import type { MarketData, ShipSnapshot } from "./gameClients";
import { travelSeconds, tripFuel, type RouteWaypoint } from "./routeCost";
import { contractHold, roundTrips, tripsFor } from "./scoring";
import { tripOutOf } from "./taskFsm";

/** What finishing a contract still earns or loses. Below 0 it is a loss. */
export const contractResult = (figures: {
  totalPayment: number;
  /** Every good ever bought for the contract. */
  goodsSpent: number;
  unitsLeft: number;
  price: number;
  fuelCredits: number;
}): number => figures.totalPayment - figures.goodsSpent - figures.unitsLeft * figures.price - figures.fuelCredits;

/** The fuel `ship` burns over `targets`, a trip of `distance` (meta#545). Without a tank it is priced by distance (meta#198). */
export const fuelBurnt = (ship: ShipSnapshot, targets: string[], distance: number): number =>
  ship.fuel.capacity === 0 ? distance : tripFuel(ship.nav.flightMode, ship.nav.waypointSymbol, targets, distance);

/** A price a ship saw on the spot, and when. */
export interface SeenPrice {
  price: number;
  at: string;
}

export interface JudgedMarket {
  waypoint: string;
  price: number;
  result: number;
}

export interface ContractToJudge {
  totalPayment: number;
  goodsSpent: number;
  tradeSymbol: string;
  destinationWaypoint: string;
  /** Units still to deliver, those aboard included. */
  owed: number;
  deadline: string;
}

const distanceBetween = (waypoints: RouteWaypoint[], from: string, to: string): number | null => {
  const a = waypoints.find((w) => w.symbol === from);
  const b = waypoints.find((w) => w.symbol === to);
  return a === undefined || b === undefined ? null : Math.hypot(a.x - b.x, a.y - b.y);
};

/**
 * The markets worth buying the rest of a contract at, best first: the good is sold there, `ship` can fly every load
 * still owed from where it is, in its own mode, and arrive before the deadline, and the result is above 0. A price
 * seen on the spot stands in for the stored one until the market's row is read later than it was seen.
 */
export function judgeMarkets(input: {
  contract: ContractToJudge;
  ship: ShipSnapshot;
  markets: Iterable<MarketData>;
  seen: Readonly<Record<string, SeenPrice>>;
  routeWaypoints: RouteWaypoint[];
  fuelCreditsPerUnitDistance: number;
  now: Date;
}): JudgedMarket[] {
  const { contract, ship, markets, seen, routeWaypoints, now } = input;
  const { tradeSymbol, destinationWaypoint, owed } = contract;
  const held = ship.cargo.inventory.find((i) => i.symbol === tradeSymbol)?.units ?? 0;
  const unitsLeft = Math.max(0, owed - held);
  const trips = tripsFor(owed, contractHold(ship.cargo, tradeSymbol));
  const speed = ship.engine?.speed;

  const judged: JudgedMarket[] = [];
  for (const market of markets) {
    const good = market.tradeGoods?.find((g) => g.symbol === tradeSymbol);
    if (good === undefined) continue;
    const spot = Object.hasOwn(seen, market.symbol) ? seen[market.symbol] : undefined;
    // A row without `readAt` compares as not later.
    const newer = spot !== undefined && Date.parse(market.readAt ?? "") > Date.parse(spot.at);
    const price = spot === undefined || newer ? good.purchasePrice : spot.price;

    const targets = roundTrips(market.symbol, destinationWaypoint, trips);
    const trip = tripOutOf(ship)(routeWaypoints, ship.nav.waypointSymbol, targets, ship.fuel.current, ship.fuel.capacity);
    if (trip === null) continue;
    const toMarket = distanceBetween(routeWaypoints, ship.nav.waypointSymbol, market.symbol);
    const toDestination = distanceBetween(routeWaypoints, market.symbol, destinationWaypoint);
    if (toMarket === null || toDestination === null) continue;
    // As the check before a purchase counts it (meta#545): there with the first load, back and there for each further one.
    const seconds =
      speed === undefined || speed <= 0
        ? 0
        : (market.symbol === ship.nav.waypointSymbol ? 0 : travelSeconds(ship.nav.flightMode, toMarket, speed)) +
          (2 * trips - 1) * travelSeconds(ship.nav.flightMode, toDestination, speed);
    // An unreadable deadline compares as passed, as in `goneContract`.
    if (!(now.getTime() + seconds * 1000 < Date.parse(contract.deadline))) continue;

    const result = contractResult({
      totalPayment: contract.totalPayment,
      goodsSpent: contract.goodsSpent,
      unitsLeft,
      price,
      fuelCredits: fuelBurnt(ship, targets, trip.distance) * input.fuelCreditsPerUnitDistance,
    });
    if (result > 0) judged.push({ waypoint: market.symbol, price, result });
  }
  return judged.sort((a, b) => b.result - a.result);
}
