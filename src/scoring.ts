/**
 * The autopilot's entire decision model, as pure functions.
 *
 * Everything the planner chooses between — mine here, work that contract, go
 * refresh that market's prices — is reduced to one number: **expected credits
 * per hour**. Highest number wins. These functions are the only place that
 * number is computed.
 *
 * They are deliberately pure (no I/O, no clock, no database) for three reasons:
 *
 *  1. They are the part most worth unit-testing directly.
 *  2. `replay.ts` re-runs them over historical `planner_assignment` events to
 *     answer "what would the fleet have done with different knobs?" — which
 *     only works because scoring never touches the network.
 *  3. Reading them end to end takes a minute, which is the honest way to
 *     understand what the autopilot actually optimizes for.
 */

import { hopFuel, legFuel } from "./routeCost";

/** Hours one round trip to a target and back takes, plus fixed on-station time. */
export function cycleHours(params: {
  /** Total distance flown in one cycle, in waypoint coordinate units. */
  distance: number;
  /** Units of distance covered per hour. Calibrated from observed flights. */
  speedUnitsPerHour: number;
  /** Survey + extract + cooldown + dock + sell time that doesn't scale with distance. */
  overheadHours: number;
}): number {
  const { distance, speedUnitsPerHour, overheadHours } = params;
  if (speedUnitsPerHour <= 0) return Infinity;
  return distance / speedUnitsPerHour + overheadHours;
}

/** The trips it takes to carry `units` in `hold` (meta#465): at least one, and one where there is no hold to judge by. */
export function tripsFor(units: number, hold: number): number {
  return hold > 0 ? Math.max(1, Math.ceil(units / hold)) : 1;
}

/**
 * The room a ship has for a contract good: its capacity less the other goods aboard. Where those fill it, the capacity
 * (meta#452).
 */
export function contractHold(cargo: { capacity: number; inventory: readonly { symbol: string; units: number }[] }, tradeSymbol: string): number {
  const other = cargo.inventory.reduce((n, i) => (i.symbol === tradeSymbol ? n : n + i.units), 0);
  return other < cargo.capacity ? cargo.capacity - other : cargo.capacity;
}

/** The waypoints of `trips` round trips of a contract, in flying order: market, delivery point, market, ... */
export function roundTrips(market: string, destination: string, trips: number): string[] {
  return Array.from({ length: trips }, () => [market, destination]).flat();
}

/** Credits per hour, guarding the degenerate zero/negative-duration case. */
export function creditsPerHour(credits: number, hours: number): number {
  return hours > 0 && Number.isFinite(hours) ? credits / hours : 0;
}

export interface MiningScoreInput {
  /** Round-trip distance: out to the field and back to a market. */
  roundTripDistance: number;
  /**
   * What one full mine-and-sell cycle at THIS field is worth. Measured from
   * completed cycles at this field where we have them; a fleet-wide average or
   * the cold-start prior otherwise. This is the term that makes one field score
   * differently from another — without it, scoring collapses to "nearest field".
   */
  creditsPerCycle: number;
  /** Policy multiplier: how much the operator favors mining over other work. */
  taskWeight: number;
  speedUnitsPerHour: number;
  overheadHours: number;
}

export function miningScore(input: MiningScoreInput): { cycleHours: number; score: number } {
  const hours = cycleHours({
    distance: input.roundTripDistance,
    speedUnitsPerHour: input.speedUnitsPerHour,
    overheadHours: input.overheadHours,
  });
  return { cycleHours: hours, score: creditsPerHour(input.creditsPerCycle * input.taskWeight, hours) };
}

export interface ContractScoreInput {
  /** Payment minus procurement minus travel: frozen at evaluation, adjusted to the ship's own route by the planner (meta#321). */
  expectedProfit: number;
  /** Hours for the ship's own route, or the frozen ones for a row recorded before travel_distance (meta#321). */
  cycleHours: number;
  taskWeight: number;
}

export function contractScore(input: ContractScoreInput): number {
  return creditsPerHour(input.expectedProfit * input.taskWeight, input.cycleHours);
}

export interface ScoutScoreInput {
  /** One-way distance to the market. Scouting doesn't require coming back. */
  distance: number;
  /** Hours since this market's prices were last refreshed. */
  elapsedHours: number;
  /** Staleness at which a refresh is worth its full `creditsPerRefresh`. */
  stalenessThresholdHours: number;
  /**
   * What refreshing one market's prices is worth in credits. Unlike mining
   * revenue this can't be measured directly — it's the cost of the bad
   * decisions stale prices cause, which we never observe because we never see
   * the trade we didn't make. It is therefore a pure policy judgment, and the
   * only scouting knob (see `KNOB_DEFINITIONS`).
   */
  creditsPerRefresh: number;
  speedUnitsPerHour: number;
  overheadHours: number;
}

/**
 * Staleness grows linearly and without bound: a market unseen for twice the
 * threshold is worth twice as much to visit. That's what makes the planner
 * rotate through markets on its own — refreshing one drops its score to zero,
 * so the next-stalest naturally becomes the best scouting candidate. No
 * explicit cooldown or round-robin needed.
 */
export function scoutScore(input: ScoutScoreInput): { cycleHours: number; stalenessFactor: number; score: number } {
  const hours = cycleHours({
    distance: input.distance,
    speedUnitsPerHour: input.speedUnitsPerHour,
    overheadHours: input.overheadHours,
  });
  const stalenessFactor = input.stalenessThresholdHours > 0 ? input.elapsedHours / input.stalenessThresholdHours : 0;
  return {
    cycleHours: hours,
    stalenessFactor,
    score: creditsPerHour(input.creditsPerRefresh * stalenessFactor, hours),
  };
}

/**
 * Would taking on this work drop the agent below its cash floor? Applied before
 * scoring matters at all: a candidate that breaches the floor is not scored
 * against, it's removed. Running out of credits with no fuel money is the
 * classic SpaceTraders death spiral, and it is not recoverable in-game.
 */
export function breachesReserveFloor(params: {
  currentCredits: number;
  estimatedCost: number;
  reserveFloor: number;
}): boolean {
  return params.currentCredits - params.estimatedCost < params.reserveFloor;
}

/**
 * What the stored `expectedProfit` is counted against: the whole payment, or, once the row's figure is one of the rest
 * (meta#607, `restUnits`), the part still to come on fulfilling.
 */
export function paymentAhead(contract: { totalPayment: number; onFulfilled?: number; restUnits?: number }): number {
  return contract.restUnits === undefined ? contract.totalPayment : (contract.onFulfilled ?? contract.totalPayment);
}

/**
 * What a stored contract spends before its payment lands, as the planner and the contracts read judge the reserve
 * floor (meta#193): `totalPayment - expectedProfit` is procurement plus travel combined, a conservative upper bound.
 * One function because its callers must agree: `scoreContracts`, the list's `waiting: reserve-floor` and discovery
 * before it accepts (meta#465).
 */
export function contractBreachesReserveFloor(params: {
  contract: { totalPayment: number; expectedProfit: number; onFulfilled?: number; restUnits?: number };
  currentCredits: number;
  reserveFloor: number;
}): boolean {
  const { contract, currentCredits, reserveFloor } = params;
  return breachesReserveFloor({ currentCredits, estimatedCost: paymentAhead(contract) - contract.expectedProfit, reserveFloor });
}

/**
 * The credits every reserve-floor check is judged on (meta#198): the copy's balance minus what assigned contracts have
 * yet to buy. With several ships, a contract is chosen against the balance ticks before its purchase lands; without
 * this a second ship could be given a second contract the balance covers only alone. The one subtraction, so the
 * planner (mining, contract and scout floors, `assignTarget` and `evaluateShip` alike) and the Contracts read agree.
 * Discovery alone judges more before it accepts (meta#465): the advance, and accepted rows nobody works yet.
 */
export function floorCredits(context: { credits: number; committedCredits: number }): number {
  return context.credits - context.committedCredits;
}

/**
 * What the given assigned contracts still have to spend (meta#198): per row the not-yet-bought share of the
 * reserve-floor estimate `totalPayment - expectedProfit`, that is the estimate times `unitsToBuy / unitsRequired`.
 * `unitsRequired` is the row's current value, which only ever falls from the units the estimate was made for (a hand
 * delivery, a release), so the share is never smaller than the true one: it may over-reserve, never under-reserve.
 * A row owing nothing, or with no finite estimate (an unworkable row, never assigned), reserves nothing.
 */
export function committedContractSpend(rows: readonly { totalPayment: number; expectedProfit: number; unitsRequired: number; unitsToBuy: number }[]): number {
  let total = 0;
  for (const row of rows) {
    const estimate = row.totalPayment - row.expectedProfit;
    if (!Number.isFinite(estimate) || estimate <= 0 || row.unitsRequired <= 0 || row.unitsToBuy <= 0) continue;
    total += estimate * Math.min(1, row.unitsToBuy / row.unitsRequired);
  }
  return total;
}

/**
 * Is this candidate assignable at all? Reachable, affordable, and worth
 * something — the last clause is why `mine.taskWeight = 0` disables mining
 * instead of merely demoting it.
 *
 * One function because two callers must agree: the planner deciding, and
 * `replay.ts` re-deciding under different knobs. Replay used to spell out only
 * the reserve-floor half, so it would report a field as chosen where the
 * planner had logged `planner_no_viable_target` — a silent lie in the exact
 * tool an operator uses to check a knob change before making it.
 */
export function isViableCandidate(candidate: {
  reachable: boolean;
  breachesReserveFloor: boolean;
  score: number;
}): boolean {
  return candidate.reachable && !candidate.breachesReserveFloor && candidate.score > 0;
}

/** What ranking the sell markets needs from the calibrated model and the flight records (meta#393). */
export interface SellModel {
  speedUnitsPerHour: number;
  /** Credits per ship fuel unit. */
  fuelCreditsPerUnitDistance: number;
  overheadHours: number;
  /** Ship fuel burnt per unit of distance in the ship's flight mode. */
  fuelPerDistance: number;
  fuelRateSource: "ship" | "mode" | "assumed";
  /** The ship's mode, for the rate while no flight in it has been measured. */
  flightMode?: string;
}

export interface SellBuyer {
  waypoint: string;
  x: number;
  y: number;
  unitPrice: number;
  /** The length of the route over refuel stops (meta#456): counted instead of the straight line, with no cut on the fuel aboard. */
  plannedDistance?: number;
}

export interface SellChoice {
  waypoint: string;
  unitPrice: number;
  distance: number;
  fuelUnits: number;
  fuelCost: number;
  hours: number;
  creditsPerHour: number;
}

/**
 * The buyer after whose leg the cycle has earned most per hour: what it already sold plus this sale less the leg's
 * fuel, over the hours since it started plus the leg. One direct flight, on the fuel aboard, unless the buyer says how
 * far its route over stops is; a ship without a tank reaches all. When nothing is above 0 the largest amount wins: a loss spread over more hours would favour the farthest.
 */
export function rankSellMarkets(params: {
  from: { waypoint: string; x: number; y: number };
  buyers: SellBuyer[];
  units: number;
  fuel: { current: number; capacity: number };
  cycleRevenue: number;
  /** Hours since the cycle started. */
  elapsedHours: number;
  model: SellModel;
}): { best: SellChoice | null; outOfRange: number } {
  const { from, buyers, units, fuel, cycleRevenue, elapsedHours, model } = params;
  const candidates = buyers.flatMap((buyer) => {
    const distance = buyer.plannedDistance ?? Math.hypot(buyer.x - from.x, buyer.y - from.y);
    const fuelUnits =
      buyer.waypoint === from.waypoint || fuel.capacity === 0
        ? 0
        : model.fuelRateSource === "assumed" || model.flightMode === "DRIFT"
          ? legFuel(model.flightMode, hopFuel(distance))
          : Math.ceil(model.fuelPerDistance * hopFuel(distance));
    if (fuel.capacity !== 0 && buyer.plannedDistance === undefined && fuelUnits > fuel.current) return [];
    const fuelCost = fuelUnits * model.fuelCreditsPerUnitDistance;
    const net = buyer.unitPrice * units - fuelCost;
    const leg = cycleHours({ distance, speedUnitsPerHour: model.speedUnitsPerHour, overheadHours: model.overheadHours });
    const hours = Math.max(1 / 3600, Math.max(0, elapsedHours) + leg);
    const amount = cycleRevenue + net;
    const choice: SellChoice = {
      waypoint: buyer.waypoint,
      unitPrice: buyer.unitPrice,
      distance,
      fuelUnits,
      fuelCost,
      hours,
      creditsPerHour: creditsPerHour(amount, hours),
    };
    return [{ choice, amount, net }];
  });
  const profitable = candidates.some((c) => c.amount > 0);
  const rank = (c: (typeof candidates)[number]): number => (profitable ? c.choice.creditsPerHour : c.amount);
  const sorted = [...candidates].sort(
    (a, b) => rank(b) - rank(a) || b.net - a.net || a.choice.waypoint.localeCompare(b.choice.waypoint)
  );
  return { best: sorted.at(0)?.choice ?? null, outOfRange: buyers.length - candidates.length };
}

/** The most a ship may cost at the yard (meta#518): 10 % above the price the operator was shown, fixed. */
export const priceLimitOf = (shownPrice: number): number => Math.floor((shownPrice * 11) / 10);
