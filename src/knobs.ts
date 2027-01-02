import type { Pool, QueryResultRow } from "pg";
import { withTransaction } from "./transaction";

/**
 * Which kind of number a knob holds. This distinction is the reason knobs are
 * trustworthy at all, so it's worth stating plainly:
 *
 * - **`model`** — a claim about how the universe behaves ("ships fly 30 units
 *   an hour", "a mining cycle nets 5000 credits"). These are *facts to be
 *   measured*, not preferences. The autopilot calibrates them from its own
 *   observations (see `observations.ts`); the stored value is only a cold-start
 *   prior for before there's data. Editing one doesn't change reality — it
 *   changes what the planner *believes* about reality, which is how you get a
 *   fleet confidently flying to the wrong asteroid. Operators can still write
 *   them (useful for testing a hypothesis); the AI supervisor cannot.
 *
 * - **`policy`** — a preference with no true value ("favor contracts over
 *   mining", "never drop below 50k credits"). Nothing can measure these; they
 *   encode what the operator wants. This is the only class the AI supervisor
 *   may write, and it's a complete set of levers for the trade-offs it's asked
 *   to manage.
 *
 * - **`alert`** — the thresholds that decide when something is wrong. Held
 *   deliberately out of the AI's reach: an agent that can widen its own alarm
 *   thresholds will eventually resolve "profit dropped" by deciding profit
 *   drops are fine. Only an operator moves these.
 */
export type KnobClass = "model" | "policy" | "alert";

export const KNOB_CLASSES: readonly KnobClass[] = ["model", "policy", "alert"];

export const isKnobClass = (value: unknown): value is KnobClass =>
  typeof value === "string" && (KNOB_CLASSES as readonly string[]).includes(value);

export interface KnobDefinition {
  name: string;
  class: KnobClass;
  default: number;
  min: number;
  max: number;
  description: string;
  /** A `policy` knob only the operator may write, never the AI supervisor (meta#483: what trading may spend). */
  operatorOnly?: boolean;
}

/**
 * Every tunable number in the autopilot, with its bounds. Bounds live in the
 * `knob` table (seeded and re-synced from here on boot) so a write is validated
 * against schema data rather than a hardcoded switch statement.
 *
 * Adding a knob here is enough to create it; removing one here deletes it on
 * the next boot, so this list is always the complete and current set. It is
 * also the source of the `KnobName` type, so a typo in a knob name anywhere in
 * the code is a compile error rather than a `NaN` score at runtime.
 */
export const KNOB_DEFINITIONS = [
  // --- Model: measured from observation, these values are only cold-start priors ---
  {
    name: "mine.creditsPerCyclePrior",
    class: "model",
    default: 5000,
    min: 0,
    max: 1_000_000,
    description:
      "Assumed revenue of one mine-and-sell cycle before any cycle has actually been observed. " +
      "Once cycles complete, per-field measured averages replace this — it only governs a cold fleet.",
  },
  {
    name: "travel.speedUnitsPerHourPrior",
    class: "model",
    default: 30,
    min: 1,
    max: 1000,
    description:
      "Assumed ship speed (distance units per hour) before any flight has been timed. " +
      "Replaced by the measured average of real departure-to-arrival flights once available.",
  },
  {
    name: "cycle.overheadHoursPrior",
    class: "model",
    default: 0.3,
    min: 0,
    max: 5,
    description:
      "Assumed non-travel time per cycle (survey + extract + cooldown + dock + sell) before any " +
      "cycle has been observed. Replaced by measured cycle time minus measured travel time.",
  },
  {
    name: "cycle.transactOverheadHoursPrior",
    class: "model",
    default: 0.1,
    min: 0,
    max: 5,
    description:
      "Assumed non-travel time for a task that only docks and transacts (a scout's market read, a contract's " +
      "purchase, delivery or fulfil) until such a task has finished. Replaced by measured task time minus " +
      "flight time, waiting for work not counted. A shorter figure raises scout and short contract scores " +
      "against mining, a longer one lowers them. The sell leg ranks its markets with this figure too, always the " +
      "knob, never the measured time.",
  },
  {
    name: "fuel.creditsPerUnitDistancePrior",
    class: "model",
    default: 0.8,
    min: 0,
    max: 1000,
    description:
      "Assumed credits of fuel burned per unit of distance, used for reserve-floor safety checks, contract profit " +
      "estimates and the sell-market choice. Replaced by the measured average of real refuel purchases once available.",
  },
  {
    name: "observation.halfLifeHours",
    class: "model",
    default: 6,
    min: 0.25,
    max: 720,
    description:
      "How fast old observations stop counting. An observation this many hours old carries half the " +
      "weight of a fresh one. Lower = adapts faster to a changing market, but noisier.",
  },

  // --- Policy: preferences with no measurable "true" value ---
  {
    name: "mine.taskWeight",
    class: "policy",
    default: 1,
    min: 0,
    max: 10,
    description: "How much to favor mining. Multiplies every mining score; 0 disables mining entirely.",
  },
  {
    name: "contract.taskWeight",
    class: "policy",
    default: 1,
    min: 0,
    max: 10,
    description: "How much to favor contracts, in the same units as mine.taskWeight. 0 disables contract work.",
  },
  {
    name: "contract.minProfitThreshold",
    class: "policy",
    default: 0,
    min: -1_000_000,
    max: 1_000_000,
    description: "A contract is only accepted if its expected profit exceeds this. Raise it to be pickier.",
  },
  {
    name: "scout.creditsPerRefresh",
    class: "policy",
    default: 500,
    min: 0,
    max: 1_000_000,
    description:
      "What refreshing one market's prices is worth. Unlike mining revenue this can't be measured — it's " +
      "the cost of decisions made on stale prices, which we never see. Also doubles as scouting's on/off " +
      "switch and its task weight: 0 disables scouting, except the flight to a faction waypoint for a contract.",
  },
  {
    name: "scout.stalenessThresholdHours",
    class: "policy",
    default: 0.5,
    min: 0.1,
    max: 168,
    description:
      "Hours of staleness at which a market refresh is worth its full scout.creditsPerRefresh. " +
      "Value grows linearly past this, so a market unseen for twice this long is worth twice as much.",
  },
  {
    name: "credit.reserveFloor",
    class: "policy",
    // Deliberately not 0. At zero the check reduces to "would this take the
    // balance negative", which reserves nothing and only blocks work the agent
    // already cannot afford — so the guard against the unrecoverable
    // out-of-fuel-money spiral shipped nominally on and functionally absent.
    // 5000 is roughly ten round trips' fuel at the prior rate: enough that a
    // ship can always still reach a market. Turning the protection off should
    // cost an explicit write, not be what happens if nobody thinks about it.
    default: 5000,
    min: 0,
    max: 100_000_000,
    description:
      "Cash floor. The planner never takes on work whose estimated cost would drop credits below this. " +
      "0 disables the floor entirely, which risks the unrecoverable out-of-fuel-money spiral.",
  },
  {
    name: "ship.maxPaybackHours",
    class: "policy",
    default: 24,
    min: 1,
    max: 336,
    description:
      "A ship is proposed for purchase only when what it would earn pays its price back in fewer hours than this " +
      "(meta#518). Nothing is ever bought without the operator.",
  },
  {
    name: "mine.failureRetryLimit",
    class: "policy",
    default: 3,
    min: 1,
    max: 20,
    description: "Consecutive failures on one target before the planner gives up on it and reassigns.",
  },
  {
    name: "replan.debounceSeconds",
    class: "policy",
    default: 30,
    min: 1,
    max: 600,
    description:
      "Minimum seconds between fleet replans. A burst of triggers inside this window coalesces into one replan.",
  },

  // Trading (meta#483). Its weight comes with the change that lets the planner assign it.
  {
    name: "trade.minMarginPercent",
    class: "policy",
    operatorOnly: true,
    default: 10,
    min: 0,
    max: 1000,
    description:
      "A batch of a trade is bought only if it is expected to gain at least this percentage of its cost, after fuel, " +
      "and always something. Only the operator changes it.",
  },
  {
    name: "trade.maxCreditsShare",
    class: "policy",
    operatorOnly: true,
    default: 10,
    min: 0.1,
    max: 100,
    description: "The most of the credits above the cash floor, in percent, that one trade may spend on goods. Only the operator changes it.",
  },
  {
    name: "trade.maxPriceAgeMinutes",
    class: "policy",
    operatorOnly: true,
    default: 30,
    min: 1,
    max: 1440,
    description: "A trade is only started on prices read at most this many minutes ago. Only the operator changes it.",
  },

  // --- Alert: what counts as "something is wrong". Operator-only, never AI ---
  {
    name: "anomaly.shipIdleMinutes",
    class: "alert",
    default: 10,
    min: 1,
    max: 1440,
    description:
      "Minutes a ship can sit without progress (while armed and live) before it's flagged idle. " +
      "Time spent inside a known wait — a flight or a cooldown — doesn't count.",
  },
  {
    name: "anomaly.profitDropFraction",
    class: "alert",
    default: 0.5,
    min: 0,
    max: 1,
    description: "Earnings are stalled if the autopilot's earnings of the newest hour fall below this fraction of the mean of the earlier hours of the last 6.",
  },
  {
    name: "anomaly.noEarningsMinutes",
    class: "alert",
    default: 60,
    min: 5,
    max: 1440,
    description:
      "Minutes the autopilot can be armed or paused with nothing sold at all before earnings are " +
      "flagged as stalled. The only check measured against zero rather than the fleet's own recent " +
      "history, so unlike profit drop it cannot go quiet once a dead fleet's average reaches zero.",
  },
  {
    name: "anomaly.creditsFlatWindowHours",
    class: "alert",
    default: 2,
    min: 0.25,
    max: 48,
    description: "Earnings are also stalled if total credits show no net increase across this many hours.",
  },
  {
    name: "anomaly.consecutiveFailureLimit",
    class: "alert",
    default: 3,
    min: 1,
    max: 20,
    description: "Consecutive failures on one ship that raise an anomaly, independent of the planner's own retry limit.",
  },
  {
    name: "anomaly.errorRateThreshold",
    class: "alert",
    default: 0.1,
    min: 0,
    max: 1,
    description: "Fraction of recent mining events that must be errors before the fleet is flagged as failing.",
  },
  {
    name: "anomaly.errorRateWindowMinutes",
    class: "alert",
    default: 5,
    min: 1,
    max: 1440,
    description: "Trailing window over which that error fraction is computed.",
  },
  {
    name: "anomaly.marketStalenessMinutes",
    class: "alert",
    default: 30,
    min: 5,
    max: 1440,
    description:
      "Minutes since a ship last refreshed a market's prices in person before a market the planner is " +
      "deciding on is flagged stale.",
  },
  {
    name: "reconcile.intervalMinutes",
    class: "alert",
    default: 5,
    min: 0,
    max: 1440,
    description: "Minutes between full reconciles of the stored copy with the game. 0 switches the timer off.",
  },
  {
    name: "anomaly.shipConditionPercent",
    class: "alert",
    default: 50,
    min: 0,
    max: 100,
    description:
      "A ship whose frame, reactor or engine condition is under this percentage is a problem (ship_condition_low). " +
      "0 switches the check off. Nothing is repaired.",
  },
  {
    name: "anomaly.dedupeCooldownMinutes",
    class: "alert",
    default: 15,
    min: 1,
    max: 1440,
    description: "How long an already-fired anomaly stays suppressed, so one open problem doesn't page every tick.",
  },
] as const satisfies readonly KnobDefinition[];

export type KnobName = (typeof KNOB_DEFINITIONS)[number]["name"];

/** Every knob's current value, keyed by name. Complete by construction — see `KnobRepo.getValues`. */
export type KnobValues = Record<KnobName, number>;

export const KNOB_NAMES: readonly KnobName[] = KNOB_DEFINITIONS.map((d) => d.name);

export const KNOB_DEFINITIONS_BY_NAME: ReadonlyMap<string, KnobDefinition> = new Map(
  KNOB_DEFINITIONS.map((d) => [d.name, d])
);

export interface Knob {
  name: string;
  class: KnobClass;
  value: number;
  default: number;
  min: number;
  max: number;
  description: string;
}

/**
 * A tuned value a boot moved to fit newly-tightened bounds.
 *
 * Every API-driven change writes a `knob_changed` event; this one used to
 * write nothing, so an operator's 500,000 credit floor could become 100,000 on
 * a redeploy while the audit trail still showed 500,000 as the last intended
 * value. The configuration and its own history disagreed, with nothing marking
 * the moment they diverged. The caller logs these — see `migrate`'s callers.
 */
export interface KnobClamp {
  name: string;
  previousValue: number;
  newValue: number;
  min: number;
  max: number;
}

export class KnobNotFoundError extends Error {
  constructor(name: string) {
    super(`unknown knob "${name}"`);
  }
}

/**
 * A caller tried to write a knob of a class it may not write.
 *
 * The three-class model was previously enforced only on reads — the supervisor
 * was *shown* policy knobs and trusted not to name any other. Nothing stopped
 * `PUT /planner/knobs/anomaly.errorRateThreshold {"value": 1}` from landing as
 * an ordinary `knob_changed` event, which is the exact move the class model
 * exists to prevent: an agent resolving "the error alarm fired" by making the
 * error alarm unable to fire.
 */
export class KnobClassForbiddenError extends Error {
  constructor(name: string, knobClass: KnobClass, allowed: readonly KnobClass[]) {
    const article = knobClass === "alert" ? "an" : "a";
    super(`${name} is ${article} ${knobClass} knob; this caller may only write ${allowed.join(", ")}`);
  }
}

/** A machine tried to write a knob that is the operator's alone; a {@link KnobClassForbiddenError} to its route. */
export class KnobOperatorOnlyError extends KnobClassForbiddenError {
  constructor(name: string, knobClass: KnobClass) {
    super(name, knobClass, []);
    this.message = `${name} may only be changed by the operator`;
  }
}

const isOperatorOnly = (name: string): boolean => KNOB_DEFINITIONS_BY_NAME.get(name)?.operatorOnly === true;

export class KnobOutOfRangeError extends Error {
  constructor(name: string, value: number, min: number, max: number) {
    super(`${name} must be between ${String(min)} and ${String(max)}, got ${String(value)}`);
  }
}

/** Knobs that count whole units; a fraction is refused at the write (the reconcile period is whole minutes). */
const WHOLE_NUMBER_KNOBS: ReadonlySet<string> = new Set(["reconcile.intervalMinutes"]);

export class KnobNotWholeError extends KnobOutOfRangeError {
  constructor(name: string, value: number) {
    super(name, value, 0, 0);
    this.message = `${name} must be a whole number, got ${String(value)}`;
  }
}

const FUEL_PRIOR = "fuel.creditsPerUnitDistancePrior";

const KNOB_SELECT = "SELECT name, knob_class, value, default_value, min_value, max_value FROM knob";

/**
 * Brings the `knob` table in line with KNOB_DEFINITIONS.
 *
 * An operator's *tuned value* always survives a redeploy — that's the whole
 * point of storing it — but everything else about a knob (its class, bounds,
 * default) is code, and code wins. A knob dropped from the definitions is
 * deleted rather than left behind: an orphan row would still appear in the API
 * and in the AI supervisor's tool list, offering a lever wired to nothing.
 *
 * A tuned value that no longer fits newly-tightened bounds is clamped, not
 * discarded, so a redeploy can never leave a value the write path itself would
 * reject.
 */
export async function syncKnobDefinitions(pool: Pool): Promise<KnobClamp[]> {
  const clamps: KnobClamp[] = [];
  // meta#463: the fuel prior's default was 5. A stored 5 nobody set follows the new default; a `knob_changed` event of
  // this knob means a hand set the value. The new default is stored with it, so this finds nothing on the next boot.
  const moved = await pool.query<{ value: number; min_value: number; max_value: number }>(
    `UPDATE knob SET value = $2, default_value = $2
      WHERE name = $1 AND value = 5 AND default_value = 5
        AND NOT EXISTS (SELECT 1 FROM event_log WHERE type = 'knob_changed' AND detail->>'name' = $1)
      RETURNING value, min_value, max_value`,
    [FUEL_PRIOR, KNOB_DEFINITIONS_BY_NAME.get(FUEL_PRIOR)?.default]
  );
  for (const row of moved.rows) {
    clamps.push({ name: FUEL_PRIOR, previousValue: 5, newValue: row.value, min: row.min_value, max: row.max_value });
  }
  for (const def of KNOB_DEFINITIONS) {
    const { rows } = await pool.query<{ value: string | number; previous_value: string | number | null }>(
      `INSERT INTO knob (name, knob_class, value, default_value, min_value, max_value)
       VALUES ($1, $2, $3, $3, $4, $5)
       ON CONFLICT (name) DO UPDATE SET
         knob_class = EXCLUDED.knob_class,
         default_value = EXCLUDED.default_value,
         min_value = EXCLUDED.min_value,
         max_value = EXCLUDED.max_value,
         value = LEAST(GREATEST(knob.value, EXCLUDED.min_value), EXCLUDED.max_value)
       RETURNING value, (SELECT value FROM knob existing WHERE existing.name = $1) AS previous_value`,
      [def.name, def.class, def.default, def.min, def.max]
    );
    // The sub-select reads the pre-update row, so a difference here is a value
    // this boot changed without anyone asking — see KnobClamp.
    // `.at(0)`: typed as possibly absent, as the old `rows[0]?.` read was.
    const row = rows.at(0);
    const previous = row?.previous_value;
    const value = Number(row?.value);
    if (previous !== null && previous !== undefined && Number(previous) !== value) {
      clamps.push({ name: def.name, previousValue: Number(previous), newValue: value, min: def.min, max: def.max });
    }
  }
  await pool.query(`DELETE FROM knob WHERE name <> ALL($1::text[])`, [KNOB_NAMES]);
  return clamps;
}

export class KnobRepo {
  constructor(private pool: Pool) {}

  async getAll(): Promise<Knob[]> {
    const { rows } = await this.pool.query<KnobRow>(`${KNOB_SELECT} ORDER BY name`);
    return rows.map(rowToKnob);
  }

  /**
   * The knobs of one class, without the operator's alone — how the AI supervisor's tool surface is narrowed to what it
   * may write (`?class=policy`). {@link getAll} lists every knob.
   */
  async getByClass(knobClass: KnobClass): Promise<Knob[]> {
    const { rows } = await this.pool.query<KnobRow>(`${KNOB_SELECT} WHERE knob_class = $1 ORDER BY name`, [knobClass]);
    return rows.map(rowToKnob).filter((knob) => !isOperatorOnly(knob.name));
  }

  async get(name: KnobName): Promise<number> {
    const { rows } = await this.pool.query<{ value: string | number }>("SELECT value FROM knob WHERE name = $1", [name]);
    if (rows.length === 0) throw new KnobNotFoundError(name);
    return Number(rows[0].value);
  }

  /**
   * Every knob's value at once, for the planner and anything else that needs
   * most of them. Guaranteed complete: a name missing from the table (which
   * `syncKnobDefinitions` on boot should make impossible) throws here rather
   * than turning up as `undefined` inside a score.
   */
  async getValues(): Promise<KnobValues> {
    const { rows } = await this.pool.query<{ name: string; value: string | number }>("SELECT name, value FROM knob");
    const values: Partial<KnobValues> = {};
    for (const row of rows) {
      if (KNOB_DEFINITIONS_BY_NAME.has(row.name)) values[row.name as KnobName] = Number(row.value);
    }
    for (const name of KNOB_NAMES) {
      if (values[name] === undefined) throw new KnobNotFoundError(name);
    }
    return values as KnobValues;
  }

  /**
   * Reads and writes the row under one row lock, so the previousValue returned
   * is always the value actually overwritten — a plain get() followed by a
   * separate set() could interleave with a concurrent writer and report a
   * stale previousValue.
   */
  async set(name: string, value: number, allowedClasses?: readonly KnobClass[]): Promise<{ knob: Knob; previousValue: number }> {
    return withTransaction(this.pool, async (client) => {
      const { rows } = await client.query<KnobRow>(`${KNOB_SELECT} WHERE name = $1 FOR UPDATE`, [name]);
      if (rows.length === 0) throw new KnobNotFoundError(name);
      const knob = rowToKnob(rows[0]);
      // Checked here, inside the same row lock as the write, rather than by
      // the caller beforehand: a class read outside the lock is a class the
      // write cannot be sure still applies.
      if (allowedClasses !== undefined && !allowedClasses.includes(knob.class)) {
        throw new KnobClassForbiddenError(name, knob.class, allowedClasses);
      }
      // Restricted classes mean "not the operator".
      if (allowedClasses !== undefined && isOperatorOnly(name)) throw new KnobOperatorOnlyError(name, knob.class);
      if (WHOLE_NUMBER_KNOBS.has(name) && !Number.isInteger(value)) throw new KnobNotWholeError(name, value);
      if (value < knob.min || value > knob.max) {
        throw new KnobOutOfRangeError(name, value, knob.min, knob.max);
      }
      await client.query("UPDATE knob SET value = $2 WHERE name = $1", [name, value]);
      return { knob: { ...knob, value }, previousValue: knob.value };
    });
  }
}

interface KnobRow extends QueryResultRow {
  name: string;
  knob_class: string;
  value: string | number;
  default_value: string | number;
  min_value: string | number;
  max_value: string | number;
}

function rowToKnob(row: KnobRow): Knob {
  return {
    name: row.name,
    class: row.knob_class as KnobClass,
    value: Number(row.value),
    default: Number(row.default_value),
    min: Number(row.min_value),
    max: Number(row.max_value),
    // Descriptions live in code, not the database — they change with the code
    // that reads them, and nobody should have to run a migration to fix a typo.
    description: KNOB_DEFINITIONS_BY_NAME.get(row.name)?.description ?? "",
  };
}
