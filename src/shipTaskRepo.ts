import { randomUUID } from "crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import type { Clock } from "./clock";
import type { SurveyData } from "./gameClients";
import { markAlerted, markTakenByHand } from "./tradeNote";

export type MiningPhase = "TRAVEL_TO_ASTEROID" | "SURVEY" | "EXTRACT" | "TRAVEL_TO_MARKET" | "SELL";
export type ContractPhase =
  | "CONTRACT_TRAVEL_TO_SELL"
  | "CONTRACT_SELL"
  | "CONTRACT_TRAVEL_TO_MARKET"
  | "CONTRACT_PURCHASE"
  | "CONTRACT_TRAVEL_TO_DESTINATION"
  | "CONTRACT_DELIVER"
  | "CONTRACT_FULFILL";
export type ScoutPhase = "SCOUT_TRAVEL" | "SCOUT_REFRESH";
export type ConstructionPhase =
  | "CONSTRUCTION_TRAVEL_TO_MARKET"
  | "CONSTRUCTION_BUY"
  | "CONSTRUCTION_TRAVEL_TO_SITE"
  | "CONSTRUCTION_SUPPLY";
/** meta#515. */
export type SiphonPhase = "SIPHON_TRAVEL" | "SIPHON_EXTRACT" | "SIPHON_TRAVEL_TO_MARKET" | "SIPHON_SELL";
/** meta#483. */
export type TradePhase = "TRADE_TRAVEL_TO_BUY" | "TRADE_BUY" | "TRADE_TRAVEL_TO_SELL" | "TRADE_SELL";
export type TaskPhase = MiningPhase | SiphonPhase | ContractPhase | ScoutPhase | ConstructionPhase | TradePhase;
export type TaskKind = "mining" | "siphon" | "contract" | "scout" | "construction" | "trade";

/** What a trading task was given and what it has done so far (meta#483). The revenue is `cycleRevenue`. */
export interface TradeTrip {
  /** Credits the whole trip may spend on goods, fixed at the start. */
  budget: number;
  /** The share (0 to 1) of the credits above the reserve floor the whole trip may spend, judged again at each purchase. */
  share: number;
  /**
   * The least a batch must be expected to gain, in percent of its cost, the first one after fuel; a batch must gain
   * something also at 0. Absent on a row stored before the margin, which is then judged at the knob's default.
   */
  minMarginPercent?: number;
  /** How old the selling market's stored price may be for a purchase, and another market's for a reroute. */
  maxPriceAgeMs: number;
  /** Credits paid for goods. */
  spent: number;
  unitsBought: number;
  /** What a unit of the trip's first purchase cost, from which the rise of the buying price is measured. */
  firstBuyPrice?: number;
  /** The purchases of the trip so far. */
  buyBatches?: number;
  /** The one look for a better market has been taken. */
  rerouted: boolean;
  /** An amount was booked at the price seen before a call whose answer was lost. */
  estimated: boolean;
}

export interface ShipTask {
  /**
   * The construction site the ship is a member of (meta#589): set with its task, kept by the end of a cycle and by
   * nothing else (`idleTask` clears it). Absent: none.
   */
  constructionSite?: string | null;
  /** Units of the material this cycle still means to bring, those aboard included: what other ships may not buy. */
  constructionUnits?: number | null;
  /** The last price a unit was judged at, for the money those units still cost. */
  constructionPrice?: number | null;
  /** Times the site refused this load's supply: a 429 or an outage is not one. */
  constructionRefusals?: number;
  /**
   * Trading (meta#483): the good is `tradeSymbol`, `marketWaypoint` the buying market (also the task's target,
   * `asteroidWaypoint`), `destinationWaypoint` the selling market. Absent for any other kind.
   */
  trade?: TradeTrip | null;
  shipSymbol: string;
  taskKind: TaskKind;
  phase: TaskPhase;
  waitingUntil: Date | null;
  survey: SurveyData | null;
  /** Mining: the extracted good. Contract: the deliverable good. */
  tradeSymbol: string | null;
  /** Mining: the sell market. Contract: the procurement market; on the selling phases the sell market, or null before one is picked. */
  marketWaypoint: string | null;
  /**
   * Where the planner sent the ship: an asteroid field to mine, or a market to
   * scout. Null whenever the ship needs a fresh assignment — a brand new task,
   * or the moment its last one completed. See `isIdle`.
   */
  asteroidWaypoint: string | null;
  /**
   * Consecutive failures that are evidence about the current target — the game
   * refusing the action, a request it would not accept, our own code throwing.
   * Resets on any successful tick.
   */
  failureCount: number;
  /**
   * Consecutive failures that are evidence about the fleet's plumbing instead:
   * an unreachable upstream, a rejected credential. Kept apart from
   * `failureCount` because it is spent against a budget a hundred times longer
   * (see `UNRELATED_FAILURE_RETRY_MULTIPLIER`), and one number cannot be spent
   * against two budgets. Resets on any successful tick.
   */
  unrelatedFailureCount: number;
  /** Contract loop: the contract this task is working, and its delivery destination/progress. */
  contractId: string | null;
  destinationWaypoint: string | null;
  unitsDelivered: number;
  /** Contract: what the last purchase of this task paid per unit, which the reserve floor counts for the next one (meta#472). */
  paidUnitPrice?: number | null;
  /** Contract: what the purchase before the last paid per unit, at the same market (meta#607). */
  prevUnitPrice?: number | null;
  /** Contract: when this stop's market was read for the purchase (meta#607); null away from a market. */
  stopReadAt?: Date | null;
  /** Live reads of this stop's market, each counted before it is made (meta#607). */
  stopReads?: number | null;
  /** When a price was last seen at this stop (meta#607): an answered read or purchase. */
  stopSeenAt?: Date | null;
  /** Since when the market has refused a refuel the ship cannot go on without (meta#634); cleared by one that works. */
  refuelRefusedSince?: Date | null;
  /** When it last refused: the next ask waits from here. */
  refuelRefusedAt?: Date | null;
  /**
   * Running tallies for the cycle in progress. A cycle spans many ticks and can
   * survive a restart, so what it earned and how long it took can only be known
   * by accumulating here and reading it back when the cycle completes — at
   * which point it becomes one row in `mining_observation` and the planner
   * learns something. See observations.ts.
   */
  cycleStartedAt: Date | null;
  cycleRevenue: number;
  cycleTravelDistance: number;
  cycleUnitsExtracted: number;
  /**
   * The identity of the work under way (meta#476), sent with every action as `X-Work-Cycle`: one mining cycle, one
   * contract trip with its delivery, one scout assignment. Null until the next step makes one (`ensureCycle`).
   */
  cycleId: string | null;
  /** When `cycleId` was made (meta#492), null with it, and for a cycle that was running when the column came. */
  cycleBeganAt: Date | null;
  /** Last time this task's row changed — drives the ship-idle anomaly check. */
  updatedAt: Date;
  /**
   * The ship is under hand control (meta#191): the operator took it, or the autopilot did after sustained `denied`
   * (meta#137, `takeAfterDenied`). Written only by `takeManualControl`/`returnToAutopilot`: `save()` and
   * `recordFailure()` never list the column, so no tick can clear it; only the operator clears it.
   */
  manual: boolean;
  /**
   * The operator pinned this ship to one kind of work (meta#192): the planner
   * assigns it that kind or nothing. Written only by the pin/unpin routes
   * (`setPin`): `save()` and `recordFailure()` never list the column, and
   * `idleTask` spreads the row, so it survives every assignment and completion.
   */
  pinnedKind: TaskKind | null;
}

/** A ship with no assigned target — the only kind the planner (and a replan) will touch. */
export const isIdle = (task: ShipTask): boolean => task.asteroidWaypoint === null && task.contractId === null;

/** Pinned to a kind of work (meta#192) and idle: waiting on purpose, which no alarm can help. */
export const isWaitingOnPin = (task: ShipTask): boolean => task.pinnedKind !== null && isIdle(task);

/** Contract discovery accepts contracts, which spends: only for a ship that is not pinned away from them (meta#192). */
export const mayTakeContract = (task: ShipTask): boolean => task.pinnedKind === null || task.pinnedKind === "contract";

/** A step is under way with a recorded wait. Shared by the tick under Pause and the pause-state read (meta#197), so they cannot drift. */
export const hasPendingWait = (task: ShipTask): boolean => task.waitingUntil !== null;

/**
 * The blank slate a ship returns to whenever it needs a fresh planner
 * assignment: every completed task, every abandoned one, and the base every
 * new assignment is written on top of. Resets the cycle tallies too — a new
 * assignment starts a new cycle, and carrying the previous one's revenue
 * forward would corrupt the observation written when this one completes.
 */
export const idleTask = ({
  paidUnitPrice: _paid,
  prevUnitPrice: _prev,
  stopReadAt: _readAt,
  stopReads: _reads,
  stopSeenAt: _seenAt,
  refuelRefusedSince: _refusedSince,
  refuelRefusedAt: _refusedAt,
  constructionSite: _site,
  constructionUnits: _units,
  constructionPrice: _price,
  constructionRefusals: _refusals,
  trade: _trade,
  ...task
}: ShipTask): ShipTask => ({
  ...task,
  taskKind: "mining",
  phase: "TRAVEL_TO_ASTEROID",
  waitingUntil: null,
  survey: null,
  tradeSymbol: null,
  marketWaypoint: null,
  asteroidWaypoint: null,
  contractId: null,
  destinationWaypoint: null,
  unitsDelivered: 0,
  failureCount: 0,
  unrelatedFailureCount: 0,
  cycleStartedAt: null,
  cycleRevenue: 0,
  cycleTravelDistance: 0,
  cycleUnitsExtracted: 0,
  cycleId: null,
  cycleBeganAt: null,
});

const TASK_COLUMNS = `ship_symbol, task_kind, phase, waiting_until, survey, trade_symbol, market_waypoint,
       asteroid_waypoint, failure_count, unrelated_failure_count, contract_id, destination_waypoint, units_delivered,
       cycle_started_at, cycle_revenue, cycle_travel_distance, cycle_units_extracted, updated_at, manual, pinned_kind, cycle_id, cycle_began_at, paid_unit_price, prev_unit_price, stop_read_at, stop_reads, stop_seen_at,
       refuel_refused_since, refuel_refused_at, construction_site, construction_units, construction_price, construction_refusals, trade`;

interface TaskRow extends QueryResultRow {
  ship_symbol: string;
  task_kind: TaskKind;
  phase: TaskPhase;
  waiting_until: Date | null;
  survey: SurveyData | null;
  trade_symbol: string | null;
  market_waypoint: string | null;
  asteroid_waypoint: string | null;
  failure_count: number;
  unrelated_failure_count: number;
  contract_id: string | null;
  destination_waypoint: string | null;
  units_delivered: number;
  cycle_started_at: Date | null;
  cycle_revenue: string | number;
  cycle_travel_distance: string | number;
  cycle_units_extracted: string | number;
  updated_at: Date;
  manual: boolean;
  pinned_kind: TaskKind | null;
  cycle_id: string | null;
  cycle_began_at: Date | null;
  paid_unit_price: number | null;
  prev_unit_price: number | null;
  stop_read_at: Date | null;
  stop_seen_at: Date | null;
  refuel_refused_since: Date | null;
  refuel_refused_at: Date | null;
  stop_reads: number | null;
  construction_site: string | null;
  construction_units: number | null;
  construction_price: number | null;
  construction_refusals: number;
  trade: TradeTrip | null;
}

function rowToTask(row: TaskRow): ShipTask {
  return {
    shipSymbol: row.ship_symbol,
    taskKind: row.task_kind,
    phase: row.phase,
    waitingUntil: row.waiting_until,
    survey: row.survey,
    tradeSymbol: row.trade_symbol,
    marketWaypoint: row.market_waypoint,
    asteroidWaypoint: row.asteroid_waypoint,
    failureCount: row.failure_count,
    unrelatedFailureCount: row.unrelated_failure_count,
    contractId: row.contract_id,
    destinationWaypoint: row.destination_waypoint,
    unitsDelivered: row.units_delivered,
    // Absent until a purchase wrote it (meta#472).
    ...(row.paid_unit_price === null ? {} : { paidUnitPrice: row.paid_unit_price }),
    ...(row.prev_unit_price === null ? {} : { prevUnitPrice: row.prev_unit_price }),
    ...(row.stop_read_at === null ? {} : { stopReadAt: row.stop_read_at }),
    ...(row.stop_reads === null ? {} : { stopReads: row.stop_reads }),
    ...(row.stop_seen_at === null ? {} : { stopSeenAt: row.stop_seen_at }),
    ...(row.refuel_refused_since === null ? {} : { refuelRefusedSince: row.refuel_refused_since }),
    ...(row.refuel_refused_at === null ? {} : { refuelRefusedAt: row.refuel_refused_at }),
    ...(row.construction_site === null ? {} : { constructionSite: row.construction_site }),
    ...(row.construction_units === null ? {} : { constructionUnits: row.construction_units }),
    ...(row.construction_price === null ? {} : { constructionPrice: row.construction_price }),
    ...(row.construction_refusals === 0 ? {} : { constructionRefusals: row.construction_refusals }),
    ...(row.trade === null ? {} : { trade: row.trade }),
    cycleStartedAt: row.cycle_started_at,
    cycleRevenue: Number(row.cycle_revenue),
    cycleTravelDistance: Number(row.cycle_travel_distance),
    cycleUnitsExtracted: Number(row.cycle_units_extracted),
    cycleId: row.cycle_id,
    cycleBeganAt: row.cycle_began_at,
    updatedAt: row.updated_at,
    manual: row.manual,
    pinnedKind: row.pinned_kind,
  };
}

export class ShipTaskRepo {
  // Pool | PoolClient (not just Pool) so callers can pass a transaction's
  // checked-out client (see transaction.ts) to make this write part of a
  // larger atomic transaction.
  constructor(private pool: Pool | PoolClient, private clock: Clock) {}

  /**
   * Whether at least one ship the autopilot drives works on a construction site and none has work that earns (meta#589):
   * mining, siphoning (meta#515), trading (meta#483) or a contract. A scout earns nothing either. A member without work, between two cycles, counts as on the site
   * while its row changed after `memberSince`.
   */
  async onSiteAndNoneEarning(memberSince: Date): Promise<boolean> {
    const { rows } = await this.pool.query<{ quiet: boolean | null }>(
      `SELECT bool_or(CASE WHEN working THEN task_kind = 'construction' ELSE construction_site IS NOT NULL AND updated_at > $1 END)
          AND NOT bool_or(working AND task_kind IN ('mining', 'siphon', 'contract', 'trade')) AS quiet
         FROM (SELECT *, asteroid_waypoint IS NOT NULL OR contract_id IS NOT NULL AS working FROM ship_task WHERE NOT manual) driven`,
      [memberSince]
    );
    return rows[0].quiet === true;
  }

  async getOrCreate(shipSymbol: string): Promise<ShipTask> {
    const existing = await this.get(shipSymbol);
    if (existing !== null) return existing;

    await this.pool.query(
      `INSERT INTO ship_task (ship_symbol, phase, updated_at)
       VALUES ($1, 'TRAVEL_TO_ASTEROID', $2)
       ON CONFLICT (ship_symbol) DO NOTHING`,
      [shipSymbol, this.clock.now()]
    );
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- the INSERT above guarantees the row exists, and nothing deletes ship_task rows
    return (await this.get(shipSymbol))!;
  }

  async get(shipSymbol: string): Promise<ShipTask | null> {
    const { rows } = await this.pool.query<TaskRow>(
      `SELECT ${TASK_COLUMNS} FROM ship_task WHERE ship_symbol = $1`,
      [shipSymbol]
    );
    if (rows.length === 0) return null;
    return rowToTask(rows[0]);
  }

  /** `get`, locking the row until the caller's transaction ends: what the drop of a manual ship's task reads (meta#191). */
  async getForUpdate(shipSymbol: string): Promise<ShipTask | null> {
    const { rows } = await this.pool.query<TaskRow>(
      `SELECT ${TASK_COLUMNS} FROM ship_task WHERE ship_symbol = $1 FOR UPDATE`,
      [shipSymbol]
    );
    return rows.length === 0 ? null : rowToTask(rows[0]);
  }

  /** The rows of the given ships (none for a ship with no row), for a read that names its ships (meta#192). */
  async listFor(shipSymbols: string[]): Promise<ShipTask[]> {
    const { rows } = await this.pool.query<TaskRow>(`SELECT ${TASK_COLUMNS} FROM ship_task WHERE ship_symbol = ANY($1::text[])`, [shipSymbols]);
    return rows.map(rowToTask);
  }

  /** Every task row, ordered by ship symbol so the answer keeps its order across ticks (heap order moves with each UPDATE). */
  async listAll(): Promise<ShipTask[]> {
    const { rows } = await this.pool.query<TaskRow>(`SELECT ${TASK_COLUMNS} FROM ship_task ORDER BY ship_symbol`);
    return rows.map(rowToTask);
  }

  /**
   * Of the given ships, those with no assigned target (a brand new task, or
   * one whose cycle just completed) — the candidate set a fleet-wide replan
   * reassigns. A ship mid-task never matches this, so a replan can never
   * preempt work in flight.
   *
   * Scoped to the ships the service dispatches: a leftover row for a ship it
   * no longer owns (a universe reset) is not a candidate, because asking the
   * game about that ship fails and would fail every replan with it. Nor is a
   * manual ship (meta#191): the operator flies it.
   */
  async listIdle(shipSymbols: string[]): Promise<ShipTask[]> {
    const { rows } = await this.pool.query<TaskRow>(
      `SELECT ${TASK_COLUMNS} FROM ship_task
       WHERE asteroid_waypoint IS NULL AND contract_id IS NULL AND NOT manual AND trade_note IS NULL AND ship_symbol = ANY($1::text[])
       ORDER BY ship_symbol`,
      [shipSymbols]
    );
    return rows.map(rowToTask);
  }

  /**
   * Symbols of every task row for a ship outside `shipSymbols` — what a replan ignores, so it can say so. A manual
   * row is left out: taking any ship by hand creates one (meta#191), and that is not a leftover worth a warning.
   * So is a pinned one (meta#192): pinning any ship creates a row as well.
   */
  async listOtherShipSymbols(shipSymbols: string[]): Promise<string[]> {
    const { rows } = await this.pool.query<{ ship_symbol: string }>(
      `SELECT ship_symbol FROM ship_task WHERE NOT (ship_symbol = ANY($1::text[])) AND NOT manual AND pinned_kind IS NULL ORDER BY ship_symbol`,
      [shipSymbols]
    );
    return rows.map((r) => r.ship_symbol);
  }

  async save(task: ShipTask): Promise<void> {
    await this.pool.query(
      `UPDATE ship_task
       SET task_kind = $2, phase = $3, waiting_until = $4, survey = $5, trade_symbol = $6, market_waypoint = $7,
           asteroid_waypoint = $8, failure_count = $9, contract_id = $10, destination_waypoint = $11,
           units_delivered = $12, cycle_started_at = $13, cycle_revenue = $14, cycle_travel_distance = $15,
           cycle_units_extracted = $16, unrelated_failure_count = $17, updated_at = $18, cycle_id = $19, cycle_began_at = $20, paid_unit_price = $21,
           prev_unit_price = $22, stop_read_at = $23, stop_reads = $24, stop_seen_at = $25, construction_site = CASE
             WHEN $8::text IS NULL AND $10::text IS NULL THEN CASE WHEN manual OR pinned_kind IS NOT NULL THEN NULL ELSE $26::text END
             WHEN $2 = 'construction' THEN $26::text
           END, construction_units = $27, construction_price = $28, construction_refusals = $29, trade = $30,
           refuel_refused_since = $31, refuel_refused_at = $32
       WHERE ship_symbol = $1`,
      [
        task.shipSymbol,
        task.taskKind,
        task.phase,
        task.waitingUntil,
        task.survey,
        task.tradeSymbol,
        task.marketWaypoint,
        task.asteroidWaypoint,
        task.failureCount,
        task.contractId,
        task.destinationWaypoint,
        task.unitsDelivered,
        task.cycleStartedAt,
        task.cycleRevenue,
        task.cycleTravelDistance,
        task.cycleUnitsExtracted,
        task.unrelatedFailureCount,
        this.clock.now(),
        task.cycleId,
        task.cycleBeganAt,
        task.paidUnitPrice ?? null,
        task.prevUnitPrice ?? null,
        task.stopReadAt ?? null,
        task.stopReads ?? null,
        task.stopSeenAt ?? null,
        task.constructionSite ?? null,
        task.constructionUnits ?? null,
        task.constructionPrice ?? null,
        task.constructionRefusals ?? 0,
        task.trade ?? null,
        task.refuelRefusedSince ?? null,
        task.refuelRefusedAt ?? null,
      ]
    );
  }

  /**
   * The ship's cycle identity, made here when it has none (meta#476): a new task, the next trip and a row running at the
   * deploy are one case. `updated_at` is left alone, because `ship_idle` measures from it.
   */
  async ensureCycle(shipSymbol: string): Promise<{ cycleId: string; cycleBeganAt: Date | null }> {
    // The start is written only with a new identity: `cycle_id` on the right side is the value before this statement.
    const { rows } = await this.pool.query<{ cycle_id: string; cycle_began_at: Date | null }>(
      `UPDATE ship_task SET cycle_id = COALESCE(cycle_id, $2), cycle_began_at = CASE WHEN cycle_id IS NULL THEN $3 ELSE cycle_began_at END
       WHERE ship_symbol = $1 RETURNING cycle_id, cycle_began_at`,
      [shipSymbol, randomUUID(), this.clock.now()]
    );
    return { cycleId: rows[0].cycle_id, cycleBeganAt: rows[0].cycle_began_at };
  }

  /**
   * Sets the manual flag (meta#191), creating an idle row for a ship that has
   * none: in live mode every ship is locked to hand actions, whether or not the
   * stored copy lists it. `changed` is false when the ship was already
   * manual. The task itself is left as it is here; the take route drops it after the flag (meta#289).
   */
  async takeManualControl(shipSymbol: string): Promise<{ task: ShipTask; changed: boolean }> {
    const { rows } = await this.pool.query<TaskRow>(
      `INSERT INTO ship_task (ship_symbol, phase, updated_at, manual)
       VALUES ($1, 'TRAVEL_TO_ASTEROID', $2, true)
       ON CONFLICT (ship_symbol) DO UPDATE SET manual = true, construction_site = NULL WHERE NOT ship_task.manual
       RETURNING ${TASK_COLUMNS}`,
      [shipSymbol, this.clock.now()]
    );
    // meta#606: every take, the autopilot's own too, so a hand may have moved the hold from here on.
    await markTakenByHand(this.pool, shipSymbol);
    if (rows.length > 0) return { task: rowToTask(rows[0]), changed: true };
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- the conflict above means the row exists, and nothing deletes ship_task rows
    return { task: (await this.get(shipSymbol))!, changed: false };
  }

  /**
   * Clears the manual flag and stamps `updated_at`: `ship_idle` measures from
   * it, and a ship the operator flew for an hour has not been idle under the
   * autopilot. Null when the ship has no row; `changed` is false when it was
   * not manual.
   */
  async returnToAutopilot(shipSymbol: string): Promise<{ task: ShipTask; changed: boolean } | null> {
    const { rows } = await this.pool.query<TaskRow>(
      `UPDATE ship_task SET manual = false, updated_at = $2 WHERE ship_symbol = $1 AND manual
       RETURNING ${TASK_COLUMNS}`,
      [shipSymbol, this.clock.now()]
    );
    if (rows.length > 0) {
      // meta#606: an open trade note's wait starts again here, not at the alert that took the ship.
      await markAlerted(this.pool, shipSymbol, this.clock.now());
      return { task: rowToTask(rows[0]), changed: true };
    }
    const task = await this.get(shipSymbol);
    return task === null ? null : { task, changed: false };
  }

  /**
   * Sets or clears the pin (meta#192) on a row the caller holds locked (`getForUpdate`). Clearing stamps `updated_at` like
   * back does: `ship_idle` measures from it, and a pinned wait is not time the autopilot sat idle. Never touches the task.
   */
  async setPin(shipSymbol: string, kind: TaskKind | null): Promise<ShipTask> {
    const { rows } = await this.pool.query<TaskRow>(
      `UPDATE ship_task SET construction_site = CASE WHEN $2::text IS NULL OR asteroid_waypoint IS NOT NULL OR contract_id IS NOT NULL THEN construction_site END,
         pinned_kind = $2::text, updated_at = CASE WHEN $2::text IS NULL THEN $3 ELSE updated_at END
       WHERE ship_symbol = $1 RETURNING ${TASK_COLUMNS}`,
      [shipSymbol, kind, this.clock.now()]
    );
    return rowToTask(rows[0]);
  }

  /** A ship between two cycles that left the fleet is a member of no site (meta#589). */
  async endGoneMemberships(fleet: readonly string[]): Promise<void> {
    await this.pool.query(
      `UPDATE ship_task SET construction_site = NULL
        WHERE construction_site IS NOT NULL AND asteroid_waypoint IS NULL AND contract_id IS NULL AND NOT (ship_symbol = ANY($1))`,
      [fleet]
    );
  }

  /** Counts a live read of the stop's market before it is made (meta#607), so that a failed one counts too. */
  async noteStopRead(task: ShipTask): Promise<void> {
    await this.pool.query(`UPDATE ship_task SET stop_read_at = $2, stop_reads = $3, stop_seen_at = $6 WHERE ship_symbol = $1 AND task_kind = $5 AND contract_id IS NOT DISTINCT FROM $4`, [
      task.shipSymbol,
      task.stopReadAt ?? null,
      task.stopReads ?? null,
      task.contractId,
      task.taskKind,
      task.stopSeenAt ?? null,
    ]);
  }

  /** A refused refuel of a step that then failed (meta#634), whose task is not saved. `updated_at` stays. */
  async noteRefuelRefused(shipSymbol: string, since: Date): Promise<void> {
    await this.pool.query(`UPDATE ship_task SET refuel_refused_since = $2, refuel_refused_at = $3 WHERE ship_symbol = $1`, [
      shipSymbol,
      since,
      this.clock.now(),
    ]);
  }

  /**
   * Persists a failed tick's counters and **nothing else** — in particular not
   * `updated_at`.
   *
   * A failure is the absence of progress, and `updated_at` is what the
   * `ship_idle` check measures from, so stamping it here made a ship that had
   * been failing for half an hour look like one that had just done something.
   * The masking used to last the three ticks it took to abandon the target; it
   * would now last the whole outage budget, which is exactly the stretch the
   * check exists to notice.
   */
  async recordFailure(task: ShipTask): Promise<void> {
    await this.pool.query(
      `UPDATE ship_task SET failure_count = $2, unrelated_failure_count = $3 WHERE ship_symbol = $1`,
      [task.shipSymbol, task.failureCount, task.unrelatedFailureCount]
    );
  }
}
