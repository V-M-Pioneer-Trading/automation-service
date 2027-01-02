import type { Pool, PoolClient } from "pg";
import type { Clock } from "./clock";
import { resetConstruction } from "./construction";
import { EventLog } from "./eventLog";
import { IntervalLoop } from "./intervalLoop";
import { withTransaction } from "./transaction";

/**
 * How often the reset check asks auth-service for the game's `resetDate` (meta#352).
 * Fixed, not a knob: nothing here needs tuning, and the call is one small
 * request to our own auth-service, never to SpaceTraders.
 */
export const RESET_CHECK_INTERVAL_MS = 60_000;

/** One status call may take this long; a slower answer is "unknown". */
export const STATUS_TIMEOUT_MS = 2000;

/** An answer longer than this is refused unread. The status body is a few hundred bytes. */
export const MAX_STATUS_BYTES = 64 * 1024;

/** Every table of old-universe data this watcher empties, in the order it empties them. */
const DROPPED_TABLES = ["market_intel", "mining_observation", "travel_observation", "flight_observation", "dwell_observation"] as const;

const PLAIN_DATE = /^\d{4}-\d{2}-\d{2}$/;
const RFC3339 = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;

/**
 * A date of an auth-service `GET /auth/v1/status` body (`resetDate` unless named), as an instant, or
 * null when it is absent, blank, null or not a date (unknown, never evidence of
 * a reset). An RFC 3339 instant with an offset, or a plain date read as midnight UTC.
 */
export function parseResetDate(body: string, field: "resetDate" | "nextPredictedReset" = "resetDate"): Date | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const raw = (parsed as Partial<Record<typeof field, unknown>>)[field];
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  let ms: number;
  if (PLAIN_DATE.test(text)) ms = Date.parse(`${text}T00:00:00Z`);
  else if (RFC3339.test(text)) ms = Date.parse(text);
  else return null;
  return Number.isNaN(ms) ? null : new Date(ms);
}

/** The answer's body as text, or null when it is not a plain 200 or is longer than `MAX_STATUS_BYTES`. */
async function readStatusBody(res: Response): Promise<string | null> {
  if (res.status !== 200 || res.body === null) return null;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_STATUS_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export interface UniverseResetDeps {
  pool: Pool;
  clock: Clock;
  /** auth-service's public status route, derived from `AUTH_INTROSPECTION_URL` (config.ts). */
  statusUrl: string;
  /** Container log. `console` in production. */
  log?: (line: string) => void;
  /** Replaces `fetch` (tests). */
  fetchImpl?: typeof fetch;
}

/**
 * Drops what this service learned about an old universe once the game has reset (meta#352).
 *
 * Every poll asks auth-service's public status for the game's `resetDate`. A
 * date later than the stored one empties `market_intel`, `mining_observation`,
 * `travel_observation`, `flight_observation` and `dwell_observation` and stores the new date, all in one transaction with
 * a `universe_reset_dropped` event. The tables then refill by the normal path
 * (scouting, mining, flying), and the planner scores on its cold-start priors
 * meanwhile. It never calls SpaceTraders, never asks for a replan and never
 * asks agent-service for a reconcile.
 *
 * With nothing stored (the first poll after this ships) the observed date is
 * stored, and the five tables are dropped only if one holds a row older than
 * it: a reset since those rows were written. That is the only evidence a first
 * run has, so rows written but never timestamped by us would be missed.
 *
 * An unreadable status (any failure, a missing or null date) changes nothing,
 * and an older date than the stored one keeps the store. The loop never throws.
 */
export class UniverseResetWatcher {
  private readonly loop = new IntervalLoop(RESET_CHECK_INTERVAL_MS, () => this.tick());
  private readonly log: (line: string) => void;
  private readonly fetchImpl: typeof fetch;
  private started = false;
  private firstPollPromise: Promise<void> = Promise.resolve();
  /** True from a failed poll until the next good one: one WARN per streak, one INFO on recovery. */
  private failing = false;
  private announced = false;
  private lastOlderLogged: number | null = null;
  /** The predicted next reset of the last readable status (meta#518), in memory: the first poll runs at start. */
  private next: Date | null = null;

  constructor(private readonly deps: UniverseResetDeps) {
    this.log =
      deps.log ??
      ((line: string) => {
        console.log(line);
      });
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  /** Arms the 60 s loop and runs one poll at once (`IntervalLoop` alone first ticks after a full interval). */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.loop.start();
    this.firstPollPromise = this.loop.runOnce();
  }

  /** Resolves when the poll `start()` began has finished; never rejects. */
  firstPoll(): Promise<void> {
    return this.firstPollPromise;
  }

  stop(): Promise<void> {
    return this.loop.stop();
  }

  /** When the game is expected to reset next; null while no status has said. An unreadable poll keeps the last answer. */
  nextReset(): Date | null {
    return this.next;
  }

  /** Run exactly one poll, to completion: the test seam the other loops have. */
  forceTick(): Promise<void> {
    return this.loop.runOnce();
  }

  private async tick(): Promise<void> {
    try {
      const observed = await this.fetchResetDate();
      if (observed === null) {
        this.fail("status unreadable");
        return;
      }
      const stored = await this.apply(observed);
      this.recover();
      if (!this.announced) {
        this.announced = true;
        this.log(`universe reset check: stored ${stored.toISOString()}`);
      }
    } catch (err) {
      // Our own database failed (the HTTP side never throws): same streak rules, nothing dropped (the transaction rolled back).
      this.fail(`check failed (${err instanceof Error ? err.name : "error"})`);
    }
  }

  private fail(reason: string): void {
    if (this.failing) return;
    this.failing = true;
    this.log(`universe reset check: WARN ${reason}; nothing dropped, retrying every ${String(RESET_CHECK_INTERVAL_MS / 1000)} s`);
  }

  private recover(): void {
    if (!this.failing) return;
    this.failing = false;
    this.log("universe reset check: recovered");
  }

  /** The game's reset date, or null for any answer that is not a readable one. Never throws. */
  private async fetchResetDate(): Promise<Date | null> {
    try {
      const res = await this.fetchImpl(this.deps.statusUrl, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
      });
      const body = await readStatusBody(res);
      if (body === null) return null;
      this.next = parseResetDate(body, "nextPredictedReset");
      return parseResetDate(body);
    } catch {
      return null;
    }
  }

  /** Compares with the stored date and drops when due, in one transaction. Returns the date stored afterwards. */
  private async apply(observed: Date): Promise<Date> {
    const olderLogged = { value: false };
    const stored = await withTransaction(this.deps.pool, async (client) => {
      const { rows } = await client.query<{ reset_date: Date }>("SELECT reset_date FROM universe_reset WHERE id = 1 FOR UPDATE");
      const previous: Date | null = rows.length > 0 ? rows[0].reset_date : null;
      if (previous === null) {
        const drop = await hasRowOlderThan(client, observed);
        await client.query(
          "INSERT INTO universe_reset (id, reset_date) VALUES (1, $1) ON CONFLICT (id) DO NOTHING",
          [observed]
        );
        if (drop) await this.drop(client, null, observed);
        return observed;
      }
      if (observed.getTime() > previous.getTime()) {
        await this.drop(client, previous, observed);
        // meta#634: tasks end only on a date seen to change, never on the first run's guess from old rows. They are the
        // scheduler's to end, between its steps, so that no step saves one back.
        await client.query("UPDATE universe_reset SET reset_date = $1, tasks_due = true, seen_at = $2 WHERE id = 1", [
          observed,
          this.deps.clock.now(),
        ]);
        return observed;
      }
      if (observed.getTime() < previous.getTime()) olderLogged.value = true;
      return previous;
    });
    if (olderLogged.value && this.lastOlderLogged !== observed.getTime()) {
      this.lastOlderLogged = observed.getTime();
      this.log(`universe reset check: auth-service reports ${observed.toISOString()}, older than stored ${stored.toISOString()}; keeping the store`);
    }
    return stored;
  }

  private async drop(client: PoolClient, from: Date | null, to: Date): Promise<void> {
    const deleted: Record<string, number> = {};
    for (const table of DROPPED_TABLES) {
      const res = await client.query(`DELETE FROM ${table}`);
      deleted[table] = res.rowCount ?? 0;
    }
    await resetConstruction(client, this.deps.clock);
    await new EventLog(client, this.deps.clock).append("universe_reset_dropped", {
      from: from === null ? null : from.toISOString(),
      to: to.toISOString(),
      deleted,
    });
    this.log(`universe reset check: dropped ${JSON.stringify(deleted)} for reset ${to.toISOString()}`);
  }
}

/** Whether any of the four tables holds a row written before `date`. */
async function hasRowOlderThan(client: PoolClient, date: Date): Promise<boolean> {
  const { rows } = await client.query<{ stale: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM market_intel WHERE last_refreshed_at < $1)
         OR EXISTS (SELECT 1 FROM mining_observation WHERE observed_at < $1)
         OR EXISTS (SELECT 1 FROM travel_observation WHERE observed_at < $1)
         OR EXISTS (SELECT 1 FROM flight_observation WHERE observed_at < $1)
         OR EXISTS (SELECT 1 FROM dwell_observation WHERE observed_at < $1) AS stale`,
    [date]
  );
  return rows[0].stale;
}
