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
 * What a stored contract spends before its payment lands, as the planner and the contracts read judge the reserve
 * floor (meta#193): `totalPayment - expectedProfit` is procurement plus travel combined, a conservative upper bound.
 * One function because two callers must agree: `scoreContracts` and the list's `waiting: reserve-floor`.
 */
export function contractBreachesReserveFloor(params: {
  contract: { totalPayment: number; expectedProfit: number };
  currentCredits: number;
  reserveFloor: number;
}): boolean {
  const { contract, currentCredits, reserveFloor } = params;
  return breachesReserveFloor({ currentCredits, estimatedCost: contract.totalPayment - contract.expectedProfit, reserveFloor });
}

/**
 * The credits every reserve-floor check is judged on (meta#198): the copy's balance minus what assigned contracts have
 * yet to buy. With several ships, a contract is chosen against the balance ticks before its purchase lands; without
 * this a second ship could be given a second contract the balance covers only alone. The one subtraction, so the
 * planner (mining, contract and scout floors, `assignTarget` and `evaluateShip` alike) and the Contracts read agree.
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
