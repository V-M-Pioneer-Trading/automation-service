/**
 * The figures of "never buy at a loss" (meta#607): the one result, and the markets judged by it. Pure. The planner
 * prices an offer, and a ship judges its purchase, with the same functions, so the two cannot disagree.
 */

import type { MarketData, ShipSnapshot } from "./gameClients";
import { travelSeconds, tripFuel, type RouteWaypoint } from "./routeCost";
import { contractHold, roundTrips, tripsFor } from "./scoring";
import { tripOf, tripOutOf } from "./taskFsm";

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

/** What a ship saw on the spot, and when: the price of a unit, or that the market does not sell the good. */
export type SeenPrice = { at: string } & ({ price: number } | { notSold: true });

/**
 * Seconds until the last load arrives, from the market where the first is bought: `delivery` is the length of the planned
 * way to the delivery point, flown once with each load and back for each further one (meta#545).
 */
export const deliverySeconds = (mode: string | undefined, delivery: number, speed: number, trips: number): number =>
  (2 * trips - 1) * travelSeconds(mode, delivery, speed);

export interface JudgedMarket {
  waypoint: string;
  price: number;
  result: number;
  /** The length of the trip, from the ship through every load still owed. */
  distance: number;
  /** The fuel of that trip, as `result` counts it. */
  fuelCredits: number;
}

/** Goods were bought for it and what is paid on fulfilling is known: only the rest of it counts (`resultAt`). */
export const isHalfBought = (c: { goodsSpent?: number; onFulfilled?: number }): boolean => (c.goodsSpent ?? 0) > 0 && c.onFulfilled !== undefined;

/** The stored figures of a contract with goods bought: what is still paid less what the rest costs. */
export interface RestFigures {
  expectedProfit: number;
  /** The units still to buy the figure was judged over; its presence says the figure is one of the rest. */
  restUnits: number;
  travelDistance: number;
}

/** A judged rest as a row keeps it: fuel by distance, the baseline the planner adjusts per ship (meta#321). */
export const restFigures = (
  at: { result: number; distance: number; fuelCredits: number },
  restUnits: number,
  fuelCreditsPerUnitDistance: number
): RestFigures => ({
  expectedProfit: at.result + at.fuelCredits - at.distance * fuelCreditsPerUnitDistance,
  restUnits: Math.max(0, restUnits),
  travelDistance: at.distance,
});

export interface ContractToJudge {
  totalPayment: number;
  /** The part of the payment still to come. Unknown: the whole contract is judged. */
  onFulfilled?: number;
  goodsSpent: number;
  tradeSymbol: string;
  destinationWaypoint: string;
  /** Units still to deliver, those aboard included. */
  owed: number;
  deadline: string;
}

export interface Judging {
  contract: ContractToJudge;
  ship: ShipSnapshot;
  routeWaypoints: RouteWaypoint[];
  fuelCreditsPerUnitDistance: number;
}

const distanceBetween = (waypoints: RouteWaypoint[], from: string, to: string): number | null => {
  const a = waypoints.find((w) => w.symbol === from);
  const b = waypoints.find((w) => w.symbol === to);
  return a === undefined || b === undefined ? null : Math.hypot(a.x - b.x, a.y - b.y);
};

/**
 * The contract's result if the rest of it is bought at `market` for `price` a unit: the whole of it, with what was
 * spent before and the fuel of every load still owed. `flyable` is false where the ship, in its own mode, finds no way
 * through all of them; the fuel is then that of straight flights. Null where a waypoint is not one of the system's.
 */
export function resultAt({ contract, ship, routeWaypoints, fuelCreditsPerUnitDistance }: Judging, market: string, price: number) {
  const { tradeSymbol, destinationWaypoint, owed } = contract;
  const held = ship.cargo.inventory.find((i) => i.symbol === tradeSymbol)?.units ?? 0;
  const trips = tripsFor(owed, contractHold(ship.cargo, tradeSymbol));
  const toMarket = distanceBetween(routeWaypoints, ship.nav.waypointSymbol, market);
  const toDestination = distanceBetween(routeWaypoints, market, destinationWaypoint);
  if (toMarket === null || toDestination === null) return null;
  const targets = roundTrips(market, destinationWaypoint, trips);
  const trip = tripOutOf(ship)(routeWaypoints, ship.nav.waypointSymbol, targets, ship.fuel.current, ship.fuel.capacity);
  const distance = trip?.distance ?? toMarket + (2 * trips - 1) * toDestination;
  // The rule of meta#607, for the check before a purchase and the choice of a market: change it here. With nothing
  // bought yet, the whole contract must not be a loss. Once goods were bought, what they cost is gone either way: the
  // rest must cost less than the contract still pays, the part paid on accepting being received.
  const { onFulfilled } = contract;
  const bought = isHalfBought(contract);
  const unitsLeft = Math.max(0, owed - held);
  const fuelCredits = fuelBurnt(ship, targets, distance) * fuelCreditsPerUnitDistance;
  const result = contractResult({
    totalPayment: bought ? (onFulfilled ?? contract.totalPayment) : contract.totalPayment,
    goodsSpent: bought ? 0 : contract.goodsSpent,
    unitsLeft,
    price,
    fuelCredits,
  });
  const buys = bought ? result > 0 : result >= 0;
  return { result, buys, distance, flyable: trip !== null, trips, fuelCredits, unitsLeft };
}

/**
 * Seconds until the last load is delivered, bought at `market`: the planned ways, refuel stops and all, as the check
 * before a purchase at that market will have them. 0 without an engine speed; null where the ship has no way.
 */
export function secondsToDeliver({ contract, ship, routeWaypoints }: Judging, market: string, trips: number): number | null {
  const speed = ship.engine?.speed;
  if (speed === undefined || speed <= 0) return 0;
  const plan = (targets: string[]) => tripOf(ship)(routeWaypoints, ship.nav.waypointSymbol, targets, ship.fuel.current, ship.fuel.capacity);
  const there = plan([market]);
  const through = plan([market, contract.destinationWaypoint]);
  if (there === null || through === null) return null;
  const toMarket = market === ship.nav.waypointSymbol ? 0 : travelSeconds(ship.nav.flightMode, there.distance, speed);
  return toMarket + deliverySeconds(ship.nav.flightMode, through.distance - there.distance, speed, trips);
}

/** An unreadable deadline compares as passed, as in `goneContract`. */
export const arrivesInTime = (now: Date, seconds: number | null, deadline: string): boolean =>
  seconds !== null && now.getTime() + seconds * 1000 < Date.parse(deadline);

/**
 * The markets worth buying the rest of a contract at, best first: the good is sold there, `ship` can fly every load
 * still owed from where it is and arrive before the deadline, and the result is above 0. A price seen on the spot
 * stands in for the stored one until the market's row is read later than it was seen. `losing` lists those at 0 or
 * below too, for a caller that shows the figure and buys nothing.
 */
export function judgeMarkets(
  input: Judging & { markets: Iterable<MarketData>; seen: Readonly<Record<string, SeenPrice>>; now: Date; losing?: boolean }
): JudgedMarket[] {
  const { contract, markets, seen, now } = input;

  const judged: JudgedMarket[] = [];
  for (const market of markets) {
    const good = market.tradeGoods?.find((g) => g.symbol === contract.tradeSymbol);
    if (good === undefined) continue;
    const spot = Object.hasOwn(seen, market.symbol) ? seen[market.symbol] : undefined;
    // A row without `readAt` compares as not later.
    const newer = spot !== undefined && Date.parse(market.readAt ?? "") > Date.parse(spot.at);
    let price = good.purchasePrice;
    if (spot !== undefined && !newer) {
      if (!("price" in spot)) continue;
      price = spot.price;
    }
    // Both come out of JSON: anything but a number is no price, and never a free one.
    if (!Number.isFinite(price)) continue;

    const at = resultAt(input, market.symbol, price);
    if (!at?.flyable) continue;
    if (!arrivesInTime(now, secondsToDeliver(input, market.symbol, at.trips), contract.deadline)) continue;

    // No ship goes to a market for a contract that only breaks even.
    if (input.losing === true || (at.buys && at.result !== 0)) judged.push({ waypoint: market.symbol, price, result: at.result, distance: at.distance, fuelCredits: at.fuelCredits });
  }
  return judged.sort((a, b) => b.result - a.result);
}
