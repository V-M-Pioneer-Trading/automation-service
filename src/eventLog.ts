import type { Pool, PoolClient, QueryResultRow } from "pg";
import type { Clock } from "./clock";
import {
  ACTION_ERROR_PREDICATE,
  CREDITS_SNAPSHOT_TYPE,
  EARNING_EVENT_PREDICATE,
  LIFECYCLE_EVENT_TYPES,
  MARKET_SELECTION_TYPES,
  legacyErrorTextRemoved,
  TASK_EVENT_PREDICATE,
} from "./fleetEvents";

export interface EventLogEntry {
  id: string;
  occurredAt: string;
  type: string;
  detail: Record<string, unknown>;
}

/** What the balance read at one moment, and which row said so. */
export interface CreditsReading {
  id: string;
  credits: number;
}

/** How much of what the fleet did in a window was a failure. */
export interface TaskOutcomes {
  total: number;
  errors: number;
}

/** Whether anything was earned in a window, and when the last of it landed. */
export interface EarningsInWindow {
  count: number;
  lastEarnedAt: Date | null;
}

const ENTRY_SELECT = "SELECT id, occurred_at, type, detail FROM event_log";
const NEWEST_FIRST = "ORDER BY occurred_at DESC, id DESC";

/** The most rows any caller pages through `list()`; the retention prune never deletes the newest this many (meta#42). */
export const MAX_EVENT_PAGE = 1000;

/**
 * Types whose newest row is asked for with no lower bound in time:
 * `creditsAt` (the last snapshot at or before an instant) and
 * `lastLifecycleTransitionAt` (when the operator last armed, paused or aborted).
 * A fleet left disarmed for longer than the retention period would otherwise
 * lose both answers to a prune. Keeping, per type, the newest row older than the
 * prune horizon keeps every such answer for any instant at or after the horizon
 * the same as before the prune — and `firstCreditsSnapshotAt` too, since the
 * earliest surviving snapshot is then still older than any window that starts
 * after the horizon.
 */
const LATEST_ROW_KEPT_TYPES: readonly string[] = [CREDITS_SNAPSHOT_TYPE, ...LIFECYCLE_EVENT_TYPES, "contract_accept_attempted"];

/**
 * Append-only audit trail of autopilot lifecycle events. Never pass a token or
 * anything token-shaped as `detail` — this is the one thing in the system that
 * outlives a restart and is meant to be read back through the API.
 *
 * It also answers the questions other modules ask *of* the log, rather than
 * handing out the table. `AnomalyChecker` used to issue six of its own queries
 * against `event_log` — reaching past this class into rows it does not own, and
 * spelling out the event vocabulary a seventh and eighth time. The methods
 * below are those questions, phrased the way the caller means them: what did
 * the balance read, what did the operator last say they wanted, what did the
 * fleet earn, how much of what it did failed, which markets is it pricing
 * against. The vocabulary itself still lives in `fleetEvents.ts`.
 */
export class EventLog {
  // Pool | PoolClient so a lifecycle change can write its event inside the
  // same transaction as the state it describes (autopilotLifecycle.ts).
  constructor(private pool: Pool | PoolClient, private clock: Clock) {}

  async append(type: string, detail: Record<string, unknown> = {}): Promise<void> {
    await this.pool.query("INSERT INTO event_log (occurred_at, type, detail) VALUES ($1, $2, $3)", [
      this.clock.now(),
      type,
      detail,
    ]);
  }

  async list(limit = 100): Promise<EventLogEntry[]> {
    const { rows } = await this.pool.query<EntryRow>(`${ENTRY_SELECT} ${NEWEST_FIRST} LIMIT $1`, [limit]);
    return rows.map(rowToEntry);
  }

  /**
   * When the newest `contract_accept_attempted` event of each of these contracts was written (meta#193): every press
   * writes one just before its game call (a successful one too), and no later press calls the game until a reconcile has
   * settled long enough after it. Contracts with no such event are absent from the map. Its type is in
   * `LATEST_ROW_KEPT_TYPES`, so the prune never takes the newest one.
   */
  async acceptAttemptedAt(contractIds: string[]): Promise<Map<string, Date>> {
    const { rows } = await this.pool.query<{ contract_id: string; at: Date }>(
      `SELECT detail->>'contractId' AS contract_id, max(occurred_at) AS at
         FROM event_log
        WHERE type = 'contract_accept_attempted' AND detail->>'contractId' = ANY($1::text[])
        GROUP BY detail->>'contractId'`,
      [contractIds]
    );
    return new Map(rows.map((r) => [r.contract_id, r.at]));
  }

  /** Events at or after `since`, newest first, optionally restricted to `types`. */
  async listSince(since: Date, limit: number, types?: string[]): Promise<EventLogEntry[]> {
    const { rows } = await this.pool.query<EntryRow>(
      `${ENTRY_SELECT}
       WHERE occurred_at >= $1 AND ($2::text[] IS NULL OR type = ANY($2::text[]))
       ${NEWEST_FIRST} LIMIT $3`,
      [since, types ?? null, limit]
    );
    return rows.map(rowToEntry);
  }

  /**
   * What the agent's balance read at the last snapshot taken at or before `at`.
   *
   * "At or before", not "inside a window": snapshotting is intermittent in
   * production and jumps discretely under a `FakeClock`, so a window can easily
   * contain no snapshot at all while the balance either side of it is known
   * perfectly well.
   */
  async creditsAt(at: Date): Promise<CreditsReading | null> {
    const { rows } = await this.pool.query<{ id: string | number; detail: { credits: number | string } }>(
      `SELECT id, detail FROM event_log WHERE type = $1 AND occurred_at <= $2 ${NEWEST_FIRST} LIMIT 1`,
      [CREDITS_SNAPSHOT_TYPE, at]
    );
    if (rows.length === 0) return null;
    return { id: String(rows[0].id), credits: Number(rows[0].detail.credits) };
  }

  /** Credits paid for construction material since an instant (meta#589): an investment, not money that stopped coming in. */
  async constructionSpentSince(since: Date): Promise<number> {
    const { rows } = await this.pool.query<{ spent: string | number }>(
      `SELECT COALESCE(SUM((detail->>'totalPrice')::numeric), 0) AS spent FROM event_log WHERE type = 'construction_purchase' AND occurred_at >= $1`,
      [since]
    );
    return Number(rows[0].spent);
  }

  /**
   * When the fleet first started recording its balance at all — the answer to
   * "do we have enough history to say the balance is flat, or have we simply
   * not been watching long enough?"
   */
  async firstCreditsSnapshotAt(): Promise<Date | null> {
    const { rows } = await this.pool.query<{ earliest: Date | null }>(`SELECT MIN(occurred_at) AS earliest FROM event_log WHERE type = $1`, [
      CREDITS_SNAPSHOT_TYPE,
    ]);
    return rows[0].earliest === null ? null : new Date(rows[0].earliest);
  }

  /**
   * When the operator last said what they wanted — armed, paused or aborted.
   * A check that judges a fleet against its stated intent measures from here,
   * so a freshly armed fleet gets a full window before it is called stalled.
   */
  async lastLifecycleTransitionAt(): Promise<Date | null> {
    const { rows } = await this.pool.query<{ occurred_at: Date }>(
      `SELECT occurred_at FROM event_log WHERE type = ANY($1::text[]) ${NEWEST_FIRST} LIMIT 1`,
      [LIFECYCLE_EVENT_TYPES]
    );
    return rows.length === 0 ? null : new Date(rows[0].occurred_at);
  }

  /** What the fleet earned between two instants — every way it can earn, not just sells. */
  async earningsBetween(since: Date, until: Date): Promise<EarningsInWindow> {
    const { rows } = await this.pool.query<{ last_earned: Date | null; earnings: string | number }>(
      `SELECT MAX(occurred_at) AS last_earned, COUNT(*) AS earnings FROM event_log
       WHERE ${EARNING_EVENT_PREDICATE} AND occurred_at >= $1 AND occurred_at <= $2`,
      [since, until]
    );
    return { count: Number(rows[0].earnings), lastEarnedAt: rows[0].last_earned };
  }

  /**
   * How many ship-task events happened between two instants and how many of
   * them were failures — the numerator and denominator of the error rate, read
   * from the same rows so they cannot describe different populations.
   */
  async taskOutcomesBetween(since: Date, until: Date): Promise<TaskOutcomes> {
    const { rows } = await this.pool.query<{ total: string | number; errors: string | number }>(
      `SELECT
         COUNT(*) FILTER (WHERE ${TASK_EVENT_PREDICATE}) AS total,
         COUNT(*) FILTER (WHERE ${ACTION_ERROR_PREDICATE}) AS errors
       FROM event_log WHERE occurred_at >= $1 AND occurred_at <= $2`,
      [since, until]
    );
    return { total: Number(rows[0].total), errors: Number(rows[0].errors) };
  }

  /**
   * Every market the fleet priced a sell against since `since` — "which markets
   * are actually in use", as distinct from every market that exists. A read
   * from afar counts: pricing a decision on a stale quote is the thing worth
   * knowing about, whether or not a ship ever docked there.
   */
  async marketsPricedSince(since: Date): Promise<string[]> {
    const { rows } = await this.pool.query<{ market: string }>(
      `SELECT DISTINCT jsonb_array_elements_text(COALESCE(detail->'marketsChecked', '[]'::jsonb)) AS market
       FROM event_log WHERE type = ANY($1) AND occurred_at >= $2`,
      [MARKET_SELECTION_TYPES, since]
    );
    return rows.map((r) => r.market);
  }

  /**
   * Retention (meta#42): deletes up to `limit` of the oldest events before the
   * horizon, and returns how many went. One statement, so one short
   * transaction however large the backlog; the caller repeats it on later ticks.
   * See `pruneEventsStatement` for what survives.
   */
  async pruneBefore(cutoff: Date, limit: number): Promise<number> {
    const { text, values } = pruneEventsStatement(cutoff, limit);
    const { rowCount } = await this.pool.query(text, values);
    return rowCount ?? 0;
  }
}

/**
 * The retention delete, exported so `retention.test.ts` can `EXPLAIN` the very
 * statement `pruneBefore` runs.
 *
 * The **horizon** is the older of `cutoff` and the oldest row of the newest
 * `MAX_EVENT_PAGE` (what `list()` can serve: a fleet left disarmed for months
 * still shows its last events); with fewer rows than that it is `-infinity`
 * and nothing goes. Rows strictly before the horizon are deleted, oldest first,
 * except, per `LATEST_ROW_KEPT_TYPES`, the newest one before it (every row at
 * that instant, if several share it, so the id tie-break `creditsAt` applies
 * still finds the row it found before). That is a `max(occurred_at)` per type
 * rather than `ORDER BY occurred_at DESC, id DESC LIMIT 1`: the latter matches
 * `event_log_occurred_at_id_idx` exactly and plans as a walk of it filtered by
 * type.
 *
 * The horizon is read through a scalar sub-select, not joined, so
 * `occurred_at < (…)` is an index condition on `event_log_occurred_at_id_idx`
 * (and, per kept type, on `event_log_type_occurred_at_idx`) rather than a
 * filter over every row: once the backlog is gone a tick reads almost nothing.
 */
export function pruneEventsStatement(cutoff: Date, limit: number): { text: string; values: unknown[] } {
  return {
    text: `WITH horizon AS (
         SELECT LEAST($1::timestamptz, COALESCE(
           (SELECT occurred_at FROM event_log ${NEWEST_FIRST} OFFSET $3::int - 1 LIMIT 1),
           '-infinity'::timestamptz)) AS at
       ),
       kept AS (
         SELECT e.id FROM unnest($4::text[]) AS t(type)
         CROSS JOIN LATERAL (
           SELECT max(occurred_at) AS at FROM event_log
           WHERE type = t.type AND occurred_at < (SELECT at FROM horizon)
         ) newest
         JOIN event_log e ON e.type = t.type AND e.occurred_at = newest.at
       ),
       batch AS (
         SELECT id FROM event_log
         WHERE occurred_at < (SELECT at FROM horizon) AND id NOT IN (SELECT id FROM kept)
         ORDER BY occurred_at, id LIMIT $2::int
       )
       DELETE FROM event_log WHERE id = ANY(ARRAY(SELECT id FROM batch))`,
    values: [cutoff, limit, MAX_EVENT_PAGE, LATEST_ROW_KEPT_TYPES],
  };
}

interface EntryRow extends QueryResultRow {
  id: string | number;
  occurred_at: Date;
  type: string;
  detail: Record<string, unknown>;
}

function rowToEntry(row: EntryRow): EventLogEntry {
  return {
    id: String(row.id),
    occurredAt: row.occurred_at.toISOString(),
    type: row.type,
    detail: legacyErrorTextRemoved(row.type, row.detail),
  };
}
