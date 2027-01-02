/**
 * @file What one ship would get out of one trade opportunity (meta#483). Pure: it takes a `ShipSnapshot`, so it also
 * judges a ship that does not exist yet (meta#518). It counts the first batch only, whose price is known, so no fall of
 * the selling price enters (`expectedRevenue`, tradeBatch.ts).
 */

import { fuelBurnt } from "./contractFigures";
import type { ShipSnapshot, TradeOpportunity } from "./gameClients";
import type { DecisionContext } from "./planner";
import { cycleHours, floorCredits } from "./scoring";
import { tripOf, tripOutOf } from "./taskFsm";
import { clearsMargin } from "./tradeBatch";

export type TradeContext = DecisionContext & {
  now: Date;
  /** `tradePair` of what another ship trades, or a contract ship is still buying. */
  taken: ReadonlySet<string>;
};

export type TradeRefusal = "no-hold" | "already-aboard" | "already-flown" | "not-enough-credits" | "price-too-old" | "below-margin" | "unreachable";

export interface TradeFigures {
  units: number;
  /** Credits gained after the fuel. */
  profit: number;
  hours: number;
}

/** One ship per good and buying market. */
export const tradePair = (good: string, buyWaypoint: string): string => `${good}|${buyWaypoint}`;

export function tradeCandidate(ship: ShipSnapshot, opportunity: TradeOpportunity, context: TradeContext): TradeFigures | { reason: TradeRefusal } {
  const { knobs, model, now, taken } = context;
  const { good, buyWaypointSymbol: buy, sellWaypointSymbol: sell, purchasePrice, sellPrice } = opportunity;
  const room = ship.cargo.capacity - ship.cargo.units;
  if (room <= 0) return { reason: "no-hold" };
  if (ship.cargo.inventory.some((i) => i.symbol === good && i.units > 0)) return { reason: "already-aboard" };
  if (taken.has(tradePair(good, buy))) return { reason: "already-flown" };

  const maxAge = knobs["trade.maxPriceAgeMinutes"] * 60_000;
  // `!(<=)`: a time that does not parse is too old.
  const old = (readAt: string, later = 0): boolean => !(now.getTime() + later - Date.parse(readAt) <= maxAge);
  if (old(opportunity.buyReadAt) || old(opportunity.sellReadAt)) return { reason: "price-too-old" };

  const above = floorCredits(context) - knobs["credit.reserveFloor"];
  const affordable = Math.floor((above * (knobs["trade.maxCreditsShare"] / 100)) / purchasePrice);
  const units = Math.min(room, opportunity.buyTradeVolume, opportunity.sellTradeVolume, affordable);
  if (!(units >= 1)) return { reason: "not-enough-credits" };
  const cost = units * purchasePrice;
  const margin = knobs["trade.minMarginPercent"];
  // Before the route is worked out: the fuel only lowers it.
  if (!clearsMargin(units * sellPrice - cost, cost, margin)) return { reason: "below-margin" };

  const { waypointSymbol: from } = ship.nav;
  const { current, capacity } = ship.fuel;
  const toBuy = tripOf(ship)(context.routeWaypoints, from, [buy], current, capacity);
  // With a way out of the selling market.
  const trip = tripOutOf(ship)(context.routeWaypoints, from, [buy, sell], current, capacity);
  if (toBuy === null || trip === null) return { reason: "unreachable" };
  const speed = model.speedUnitsPerHour;
  const flightMs = cycleHours({ distance: toBuy.distance, speedUnitsPerHour: speed, overheadHours: 0 }) * 3_600_000;
  if (old(opportunity.sellReadAt, flightMs)) return { reason: "price-too-old" };

  const fuel = fuelBurnt(ship, [buy, sell], trip.distance) * model.fuelCreditsPerUnitDistance;
  if (above - cost - fuel < 0) return { reason: "not-enough-credits" };
  const profit = units * sellPrice - fuel - cost;
  if (!clearsMargin(profit, cost, margin)) return { reason: "below-margin" };
  return { units, profit, hours: cycleHours({ distance: trip.distance, speedUnitsPerHour: speed, overheadHours: model.transactOverheadHours }) };
}
