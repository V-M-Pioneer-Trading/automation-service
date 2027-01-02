import type { Pool, PoolClient } from "pg";
import type { Clock } from "./clock";
import type { KnobValues } from "./knobs";
import type { TaskKind } from "./shipTaskRepo";
import type { FlightRecord } from "./taskFsm";

/**
 * What the fleet has actually learned by flying.
 *
 * The planner needs five numbers to score anything: how much a mining cycle
 * earns, how fast ships fly, how long the non-flying part of a mining cycle and
 * of a scout or contract task takes, and what fuel costs. Every one of them is a fact about the universe, and every
 * one of them was originally a hand-typed constant — which meant the planner's
 * "expected credits per hour" was arithmetic on guesses, and mining scores
 * differed between asteroid fields only by distance.
 *
 * This module closes that loop. Completed work is recorded as observations;
 * `calibrate()` turns them into the numbers the planner scores with. The
 * matching `*Prior` knobs still exist, but only as the answer for a fleet that
 * hasn't flown yet.
 *
 * **Recency weighting**: observations decay with a half-life
 * (`observation.halfLifeHours`), so a market that got better last hour outweighs
 * how it behaved yesterday, without any single flight swinging the estimate.
 */

/** Observations older than this are not even fetched — they carry no meaningful weight. */
const MAX_OBSERVATION_AGE_HOURS = 24 * 14;
/** Cap on rows pulled per calibration, so a long-running fleet doesn't grow this query without bound. */
const MAX_OBSERVATIONS = 500;
/** The same bound for mining, but applied per field — see `recentMining`. */
const MAX_OBSERVATIONS_PER_WAYPOINT = 100;
/** The same bound for dwell samples, per task kind, so frequent scouts do not push contracts out (meta#132). */
const MAX_DWELLS_PER_KIND = 500;

/**
 * How much a field's own measurements have to outweigh the fleet average
 * before they are believed outright, expressed as the weight of a single
 * imaginary fleet-average cycle mixed into every field's estimate.
 *
 * Recency decay alone does not deliver what the model claims. A weighted mean
 * over one sample *is* that sample, so one anomalously rich cycle — a good
 * survey, a momentary price spike — could set a distant field's estimate high
 * enough to beat a closer, well-measured one. The planner then returns there,
 * and the only cycles that can correct the estimate are the ones the estimate
 * itself caused; there is no exploration term, so the error persisted until it
 * decayed out. Two pseudo-observations is enough that a lone outlier is pulled
 * most of the way back to the fleet average, while three or four real cycles
 * still move a field decisively.
 */
const FLEET_PRIOR_WEIGHT = 2;

/**
 * A refuel is bought, answered and stored in market units, and one market unit
 * is 100 fuel. In cruise flight one fuel is one unit of distance (meta#459).
 */
const FUEL_PER_MARKET_UNIT = 100;

export interface MiningObservation {
  asteroidWaypoint: string;
  revenue: number;
  cycleHours: number;
  travelDistance: number;
  unitsExtracted: number;
  observedAt: Date;
}

/**
 * Something learned by moving a ship. A completed flight contributes distance
 * and duration; a refuel contributes units bought and price. One row carries
 * whichever it saw, so each field is independently nullable.
 */
export interface TravelObservation {
  /** Flight row: distance flown. Refuel row: market units bought, not a distance. */
  distance: number;
  /** Real departure-to-arrival duration. Null on a refuel-only observation. */
  hours: number | null;
  /** Credits paid for the `distance` market units of a refuel. Null on a flight-only observation. */
  fuelCredits: number | null;
  observedAt: Date;
}

/**
 * The calibrated model the planner scores with. Every field carries its own
 * provenance so a `planner_assignment` event records not just what was
 * believed, but whether it was measured or assumed — which is the difference
 * between a decision you can defend and one you can only explain.
 */
export interface CalibratedModel {
  creditsPerCycleByWaypoint: Record<string, number>;
  /** Used for fields never mined before: the fleet-wide average, or the prior. */
  fleetCreditsPerCycle: number;
  speedUnitsPerHour: number;
  overheadHours: number;
  /**
   * The non-flying hours of a scout or contract task (meta#132). Optional only on the wire type, so a consumer's
   * older types still fit; `calibrate` always sets it (`ScoringModel`), as with the two provenance fields.
   */
  transactOverheadHours?: number;
  fuelCreditsPerUnitDistance: number;
  provenance: {
    creditsPerCycle: Provenance;
    speed: Provenance;
    overhead: Provenance;
    transactOverhead?: Provenance;
    fuel: Provenance;
    miningSampleCount: number;
    flightSampleCount: number;
    refuelSampleCount: number;
    dwellSampleCount?: number;
    /** Fields with enough history to be scored on their own measured revenue, not the fleet average. */
    waypointsWithOwnAverage: string[];
  };
}

export type Provenance = "measured" | "prior";

/** What `calibrate` returns and the planner scores with: every field set. */
export type ScoringModel = CalibratedModel & {
  transactOverheadHours: number;
  provenance: { transactOverhead: Provenance; dwellSampleCount: number };
};

export interface CalibrationPriors {
  creditsPerCyclePrior: number;
  speedUnitsPerHourPrior: number;
  overheadHoursPrior: number;
  transactOverheadHoursPrior: number;
  fuelCreditsPerUnitDistancePrior: number;
  halfLifeHours: number;
}

/** The `model`-class knobs, as the cold-start priors `calibrate` falls back to. */
export const priorsFromKnobs = (knobs: KnobValues): CalibrationPriors => ({
  creditsPerCyclePrior: knobs["mine.creditsPerCyclePrior"],
  speedUnitsPerHourPrior: knobs["travel.speedUnitsPerHourPrior"],
  overheadHoursPrior: knobs["cycle.overheadHoursPrior"],
  transactOverheadHoursPrior: knobs["cycle.transactOverheadHoursPrior"],
  fuelCreditsPerUnitDistancePrior: knobs["fuel.creditsPerUnitDistancePrior"],
  halfLifeHours: knobs["observation.halfLifeHours"],
});

/**
 * One retention batch of `flight_observation` (meta#392), oldest first. No newest page is kept: nothing lists these
 * rows. The delete probes the primary key with the batch's ids, so a tick never reads the whole table.
 */
export function pruneFlightsStatement(cutoff: Date, limit: number): { text: string; values: unknown[] } {
  return {
    text: `DELETE FROM flight_observation WHERE id = ANY(ARRAY(
         SELECT id FROM flight_observation WHERE observed_at < $1 ORDER BY observed_at LIMIT $2::int
       ))`,
    values: [cutoff, limit],
  };
}

export class ObservationRepo {
  constructor(private pool: Pool | PoolClient, private clock: Clock) {}

  /** Records one completed cycle that gathered and sold: mining, or siphoning (meta#515). */
  async recordMiningCycle(params: {
    shipSymbol: string;
    asteroidWaypoint: string;
    revenue: number;
    cycleHours: number;
    travelDistance: number;
    unitsExtracted: number;
    /** Unset: mining. */
    workKind?: "mining" | "siphon";
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO mining_observation
         (ship_symbol, asteroid_waypoint, observed_at, revenue, cycle_hours, travel_distance, units_extracted, work_kind)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        params.shipSymbol,
        params.asteroidWaypoint,
        this.clock.now(),
        params.revenue,
        params.cycleHours,
        params.travelDistance,
        params.unitsExtracted,
        params.workKind ?? "mining",
      ]
    );
  }

  /** One scout or contract task, assigned to finished, timed by the scheduler (meta#132). */
  async recordDwell(params: { shipSymbol: string; taskKind: TaskKind; taskHours: number; travelDistance: number }): Promise<void> {
    // meta#515: a siphon cycle is mostly waiting for the siphon, and is measured whole in `mining_observation`.
    // meta#483: a trade trip is no dock time either.
    if (params.taskKind === "siphon" || params.taskKind === "trade") return;
    await this.pool.query(
      `INSERT INTO dwell_observation (observed_at, ship_symbol, task_kind, task_hours, travel_distance)
       VALUES ($1, $2, $3, $4, $5)`,
      [this.clock.now(), params.shipSymbol, params.taskKind, params.taskHours, params.travelDistance]
    );
  }

  /**
   * Records one real flight (how far, how long — from the ship's own nav
   * route, so it's the game's timing rather than an estimate) or one refuel
   * (how many market units, as `distance`, and what they cost).
   */
  async recordTravel(params: { distance: number; hours?: number | null; fuelCredits?: number | null }): Promise<void> {
    await this.pool.query(
      `INSERT INTO travel_observation (observed_at, distance, hours, fuel_credits) VALUES ($1, $2, $3, $4)`,
      [this.clock.now(), params.distance, params.hours ?? null, params.fuelCredits ?? null]
    );
  }

  /** One flight of the autopilot (meta#392). Read by `fuelPerDistance`. */
  async recordFlight(flight: FlightRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO flight_observation
         (observed_at, ship_symbol, frame_symbol, engine_symbol, flight_mode, origin_waypoint, destination_waypoint,
          distance, fuel_consumed, hours)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        this.clock.now(),
        flight.shipSymbol,
        flight.frameSymbol,
        flight.engineSymbol,
        flight.flightMode,
        flight.originWaypoint,
        flight.destinationWaypoint,
        flight.distance,
        flight.fuelConsumed,
        flight.hours,
      ]
    );
  }

  /**
   * Ship fuel burnt per unit of distance in `flightMode` (meta#393): this ship's flights, else every ship's, else 1
   * (CRUISE). Each hop counts its rounded distance, at least 1, as the game charges, so a short one teaches no rate
   * below 1. Flights that burnt nothing (no tank) are left out.
   */
  async fuelPerDistance(
    shipSymbol: string,
    flightMode: string | undefined
  ): Promise<{ rate: number; source: "ship" | "mode" | "assumed" }> {
    const { rows } = await this.pool.query<{ own: number | null; fleet: number | null }>(
      `SELECT sum(fuel_consumed) FILTER (WHERE ship_symbol = $1)
                / sum(greatest(1, round(distance::numeric))::float8) FILTER (WHERE ship_symbol = $1) AS own,
              sum(fuel_consumed) / sum(greatest(1, round(distance::numeric))::float8) AS fleet
         FROM flight_observation
        WHERE flight_mode = $2 AND distance IS NOT NULL AND fuel_consumed > 0`,
      [shipSymbol, flightMode ?? null]
    );
    const { own, fleet } = rows[0];
    if (own !== null) return { rate: own, source: "ship" };
    if (fleet !== null) return { rate: fleet, source: "mode" };
    return { rate: 1, source: "assumed" };
  }

  async pruneFlightsBefore(cutoff: Date, limit: number): Promise<number> {
    const { text, values } = pruneFlightsStatement(cutoff, limit);
    const { rowCount } = await this.pool.query(text, values);
    return rowCount ?? 0;
  }

  /**
   * Recent mining cycles, capped **per field** rather than fleet-wide.
   *
   * A single global cap silently erased a rarely-mined field's own history on
   * a busy fleet: its cycles fell outside the newest N rows even though they
   * were well inside the age limit, the field reverted to the fleet average,
   * and — being the average rather than its own poor measurement — became
   * attractive again. The fleet then re-learned the same disappointment on a
   * loop. Ranking within each waypoint keeps every field's own evidence.
   */
  async recentMining(since: Date, limit = MAX_OBSERVATIONS_PER_WAYPOINT): Promise<MiningObservation[]> {
    const { rows } = await this.pool.query<{
      asteroid_waypoint: string;
      revenue: string | number;
      cycle_hours: string | number;
      travel_distance: string | number | null;
      units_extracted: string | number;
      observed_at: Date;
    }>(
      `SELECT asteroid_waypoint, revenue, cycle_hours, travel_distance, units_extracted, observed_at FROM (
         SELECT *, ROW_NUMBER() OVER (PARTITION BY asteroid_waypoint ORDER BY observed_at DESC) AS rank
         FROM mining_observation WHERE observed_at >= $1 AND work_kind = 'mining'
       ) ranked
       WHERE rank <= $2
       ORDER BY observed_at DESC`,
      [since, limit]
    );
    return rows.map((r) => ({
      asteroidWaypoint: r.asteroid_waypoint,
      revenue: Number(r.revenue),
      cycleHours: Number(r.cycle_hours),
      travelDistance: Number(r.travel_distance),
      unitsExtracted: Number(r.units_extracted),
      observedAt: r.observed_at,
    }));
  }

  async recentTravel(since: Date, limit = MAX_OBSERVATIONS): Promise<TravelObservation[]> {
    const { rows } = await this.pool.query<{
      distance: string | number;
      hours: string | number | null;
      fuel_credits: string | number | null;
      observed_at: Date;
    }>(
      `SELECT distance, hours, fuel_credits, observed_at
       FROM travel_observation WHERE observed_at >= $1 ORDER BY observed_at DESC LIMIT $2`,
      [since, limit]
    );
    return rows.map((r) => ({
      distance: Number(r.distance),
      hours: r.hours === null ? null : Number(r.hours),
      fuelCredits: r.fuel_credits === null ? null : Number(r.fuel_credits),
      observedAt: r.observed_at,
    }));
  }

  private async recentDwells(since: Date): Promise<{ taskHours: number; travelDistance: number; observedAt: Date }[]> {
    const { rows } = await this.pool.query<{ task_hours: number; travel_distance: number; observed_at: Date }>(
      `SELECT task_hours, travel_distance, observed_at FROM (
         SELECT *, ROW_NUMBER() OVER (PARTITION BY task_kind ORDER BY observed_at DESC) AS rank
         FROM dwell_observation WHERE observed_at >= $1
       ) ranked
       WHERE rank <= $2`,
      [since, MAX_DWELLS_PER_KIND]
    );
    return rows.map((r) => ({ taskHours: r.task_hours, travelDistance: r.travel_distance, observedAt: r.observed_at }));
  }

  /**
   * Turns observations into the numbers the planner scores with, falling back
   * to the `*Prior` knobs wherever nothing has been observed yet. Never throws
   * on missing data — a fleet on its first tick calibrates to exactly the
   * priors, which is the old behavior, so there is no cold-start cliff.
   */
  async calibrate(priors: CalibrationPriors): Promise<ScoringModel> {
    const now = this.clock.now();
    const since = new Date(now.getTime() - MAX_OBSERVATION_AGE_HOURS * 3_600_000);
    const [mining, travel, dwells] = await Promise.all([this.recentMining(since), this.recentTravel(since), this.recentDwells(since)]);

    const weightOf = (observedAt: Date): number => decayWeight(now, observedAt, priors.halfLifeHours);

    // --- Speed: total distance flown over total time flown, recency-weighted ---
    const speed = weightedRatio(
      travel.flatMap((t) => (t.hours === null ? [] : [{ numerator: t.distance, denominator: t.hours, weight: weightOf(t.observedAt) }]))
    );
    const speedUnitsPerHour = speed ?? priors.speedUnitsPerHourPrior;

    // --- Fuel: credits per unit of distance covered, from real refuel purchases ---
    const fuelSamples = travel.filter((t) => t.fuelCredits !== null && t.distance > 0);
    const fuel = weightedRatio(
      fuelSamples.flatMap((t) =>
        // The filter above already dropped the nulls; this narrows the type for the compiler.
        t.fuelCredits === null
          ? []
          : [{ numerator: t.fuelCredits, denominator: t.distance * FUEL_PER_MARKET_UNIT, weight: weightOf(t.observedAt) }]
      )
    );
    const fuelCreditsPerUnitDistance = fuel ?? priors.fuelCreditsPerUnitDistancePrior;

    // --- Overhead: measured cycle time minus the travel that cycle implies ---
    // Deriving it (rather than timing survey/extract/sell separately) keeps the
    // model self-consistent: cycleHours = distance/speed + overhead is exactly
    // the equation the planner scores with, so calibrating its residual means
    // predicted cycle time matches observed cycle time by construction.
    const overheadSamples = mining
      .map((m) => ({
        value: m.cycleHours - m.travelDistance / speedUnitsPerHour,
        weight: weightOf(m.observedAt),
      }))
      // A negative residual means the cycle finished faster than its travel
      // alone should allow — bad data (a clock jump, a resumed transit counted
      // twice). Clamping at zero rather than dropping it keeps a genuinely
      // fast cycle in the sample instead of biasing the average upward.
      .map((s) => ({ ...s, value: Math.max(0, s.value) }));
    const overhead = weightedMean(overheadSamples);
    const overheadHours = overhead ?? priors.overheadHoursPrior;

    // --- Transact overhead: the same residual for tasks that only dock and transact, scouts and contracts in one figure ---
    const transactOverhead = weightedMean(
      dwells.map((d) => ({
        value: Math.max(0, d.taskHours - d.travelDistance / speedUnitsPerHour),
        weight: weightOf(d.observedAt),
      }))
    );

    // --- Revenue per cycle: per field where we've mined it, fleet-wide otherwise ---
    const fleetRevenue = weightedMean(mining.map((m) => ({ value: m.revenue, weight: weightOf(m.observedAt) })));
    const fleetCreditsPerCycle = fleetRevenue ?? priors.creditsPerCyclePrior;

    // A field's own average, shrunk toward the fleet average by
    // FLEET_PRIOR_WEIGHT — so a field is trusted in proportion to how much it
    // has actually been measured, not treated as authoritative off one cycle.
    const byWaypoint: Record<string, number> = {};
    const grouped = new Map<string, { value: number; weight: number }[]>();
    for (const m of mining) {
      const bucket = grouped.get(m.asteroidWaypoint) ?? [];
      bucket.push({ value: m.revenue, weight: weightOf(m.observedAt) });
      grouped.set(m.asteroidWaypoint, bucket);
    }
    for (const [waypoint, samples] of grouped) {
      const mean = weightedMean(samples);
      if (mean === null) continue;
      const evidence = samples.reduce((total, s) => total + (Number.isFinite(s.weight) && s.weight > 0 ? s.weight : 0), 0);
      byWaypoint[waypoint] = (mean * evidence + fleetCreditsPerCycle * FLEET_PRIOR_WEIGHT) / (evidence + FLEET_PRIOR_WEIGHT);
    }

    return {
      creditsPerCycleByWaypoint: byWaypoint,
      fleetCreditsPerCycle,
      speedUnitsPerHour,
      overheadHours,
      transactOverheadHours: transactOverhead ?? priors.transactOverheadHoursPrior,
      fuelCreditsPerUnitDistance,
      provenance: {
        creditsPerCycle: fleetRevenue === null ? "prior" : "measured",
        speed: speed === null ? "prior" : "measured",
        overhead: overhead === null ? "prior" : "measured",
        transactOverhead: transactOverhead === null ? "prior" : "measured",
        fuel: fuel === null ? "prior" : "measured",
        miningSampleCount: mining.length,
        flightSampleCount: travel.filter((t) => t.hours !== null).length,
        refuelSampleCount: fuelSamples.length,
        dwellSampleCount: dwells.length,
        waypointsWithOwnAverage: Object.keys(byWaypoint).sort(),
      },
    };
  }
}

/** Half-life decay: an observation `halfLifeHours` old counts half as much as a fresh one. */
export function decayWeight(now: Date, observedAt: Date, halfLifeHours: number): number {
  if (halfLifeHours <= 0) return 1;
  const ageHours = Math.max(0, (now.getTime() - observedAt.getTime()) / 3_600_000);
  return Math.pow(0.5, ageHours / halfLifeHours);
}

/** Weighted mean, or null when there's nothing meaningful to average. */
export function weightedMean(samples: { value: number; weight: number }[]): number | null {
  let weighted = 0;
  let total = 0;
  for (const s of samples) {
    if (!Number.isFinite(s.value) || !Number.isFinite(s.weight) || s.weight <= 0) continue;
    weighted += s.value * s.weight;
    total += s.weight;
  }
  return total > 0 ? weighted / total : null;
}

/**
 * Weighted ratio of summed numerators to summed denominators — the right shape
 * for rates. Averaging each flight's own speed would let one very short hop
 * count as much as a long haul; summing distance over summed time weights each
 * flight by how much evidence it actually carries.
 */
export function weightedRatio(
  samples: { numerator: number; denominator: number; weight: number }[]
): number | null {
  let numerator = 0;
  let denominator = 0;
  for (const s of samples) {
    if (!Number.isFinite(s.numerator) || !Number.isFinite(s.denominator) || s.denominator <= 0) continue;
    if (!Number.isFinite(s.weight) || s.weight <= 0) continue;
    numerator += s.numerator * s.weight;
    denominator += s.denominator * s.weight;
  }
  return denominator > 0 && numerator > 0 ? numerator / denominator : null;
}
