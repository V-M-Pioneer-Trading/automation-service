/**
 * @file The operator's "I have seen this" on a problem of the anomaly digest (meta#513). A problem is the firings of one
 * `dedupeKey` with no longer pause between them than `PROBLEM_GAP_MS`. Detection, dedupe and delivery never read this.
 */
import type { Pool, PoolClient } from "pg";
import type { Clock } from "./clock";
import { EventLog } from "./eventLog";
import { withTransaction } from "./transaction";

/** The digest's default window: a firing is listed this long, and a problem that fires again within it goes on. */
export const PROBLEM_GAP_MINUTES = 60;

/** The one rule, the end of the window included, as the digest's read includes it. */
const stillGoingOn = (firedAt: Date, at: Date): boolean => at.getTime() - firedAt.getTime() <= PROBLEM_GAP_MINUTES * 60_000;

export interface Acknowledgement {
  /** The verified `sub` of who acknowledged; null if the center named none. */
  actor: string | null;
  at: string;
}

interface Row {
  actor: string | null;
  acknowledged_at: Date;
  /** The latest firing when it was acknowledged: what ties the row to one problem. */
  firing_at: Date;
}

const toAcknowledgement = (row: Row): Acknowledgement => ({ actor: row.actor, at: row.acknowledged_at.toISOString() });

/** The stored firings of one key from the earlier to the later of two instants, oldest first. */
async function firingsBetween(db: Pool | PoolClient, dedupeKey: string, a: Date, b: Date): Promise<Date[]> {
  const [from, to] = a <= b ? [a, b] : [b, a];
  const { rows } = await db.query<{ detected_at: Date }>(
    "SELECT detected_at FROM anomaly WHERE dedupe_key = $1 AND detected_at BETWEEN $2 AND $3 ORDER BY detected_at",
    [dedupeKey, from, to]
  );
  return rows.map((r) => r.detected_at);
}

/** Whether two firings belong to one problem, given every firing from the one to the other (and maybe more). */
function sameProblem(firings: Date[], a: Date, b: Date): boolean {
  const [from, to] = a <= b ? [a, b] : [b, a];
  const between = firings.filter((f) => f >= from && f <= to);
  return between.every((f, i) => i === 0 || stillGoingOn(between[i - 1], f));
}

export class AnomalyAcknowledgements {
  constructor(private pool: Pool, private clock: Clock) {}

  /** Null when the digest does not list the problem. A second call keeps the first mark. */
  async acknowledge(dedupeKey: string, actor: string | null): Promise<Acknowledgement | null> {
    return this.locked(dedupeKey, async (client) => {
      const now = this.clock.now();
      const latest = (
        await client.query<{ at: Date | null }>("SELECT max(detected_at) AS at FROM anomaly WHERE dedupe_key = $1", [dedupeKey])
      ).rows[0].at;
      if (latest === null || !stillGoingOn(latest, now)) return null;
      const held = (
        await client.query<Row>("SELECT actor, acknowledged_at, firing_at FROM anomaly_acknowledgement WHERE dedupe_key = $1", [dedupeKey])
      ).rows.at(0);
      if (held !== undefined && sameProblem(await firingsBetween(client, dedupeKey, held.firing_at, latest), held.firing_at, latest)) {
        return toAcknowledgement(held);
      }
      await client.query(
        `INSERT INTO anomaly_acknowledgement (dedupe_key, actor, acknowledged_at, firing_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (dedupe_key) DO UPDATE SET actor = $2, acknowledged_at = $3, firing_at = $4`,
        [dedupeKey, actor, now, latest]
      );
      await new EventLog(client, this.clock).append("anomaly_acknowledged", { dedupeKey, actor });
      return { actor, at: now.toISOString() };
    });
  }

  /** Without an acknowledgement, nothing happens. */
  async withdraw(dedupeKey: string, actor: string | null): Promise<void> {
    await this.locked(dedupeKey, async (client) => {
      const { rowCount } = await client.query("DELETE FROM anomaly_acknowledgement WHERE dedupe_key = $1", [dedupeKey]);
      if (rowCount === 0) return;
      await new EventLog(client, this.clock).append("anomaly_acknowledgement_withdrawn", { dedupeKey, actor });
    });
  }

  /** Each anomaly with the mark of its problem, or null. */
  async mark<T extends { dedupeKey: string; detectedAt: string }>(anomalies: T[]): Promise<(T & { acknowledgement: Acknowledgement | null })[]> {
    const { rows } = await this.pool.query<Row & { dedupe_key: string }>(
      "SELECT dedupe_key, actor, acknowledged_at, firing_at FROM anomaly_acknowledgement WHERE dedupe_key = ANY($1::text[])",
      [anomalies.map((a) => a.dedupeKey)]
    );
    const marks = new Map<T, Acknowledgement>();
    for (const row of rows) {
      const listed = anomalies.filter((a) => a.dedupeKey === row.dedupe_key);
      const times = [row.firing_at, ...listed.map((a) => new Date(a.detectedAt))].sort((a, b) => a.getTime() - b.getTime());
      const firings = await firingsBetween(this.pool, row.dedupe_key, times[0], times[times.length - 1]);
      for (const a of listed) {
        if (sameProblem(firings, row.firing_at, new Date(a.detectedAt))) marks.set(a, toAcknowledgement(row));
      }
    }
    return anomalies.map((a) => ({ ...a, acknowledgement: marks.get(a) ?? null }));
  }

  /**
   * Retention: forgets up to `limit` acknowledgements whose key has not fired since `cutoff`. Such a problem is long
   * over, and no digest window reaches back to it.
   */
  async pruneBefore(cutoff: Date, limit: number): Promise<number> {
    const { rowCount } = await this.pool.query(
      `DELETE FROM anomaly_acknowledgement WHERE dedupe_key IN (
         SELECT k.dedupe_key FROM anomaly_acknowledgement k
          WHERE NOT EXISTS (SELECT 1 FROM anomaly a WHERE a.dedupe_key = k.dedupe_key AND a.detected_at >= $1)
          LIMIT $2)`,
      [cutoff, limit]
    );
    return rowCount ?? 0;
  }

  /** One writer per key at a time, so calls made at once log one change. Two-key locks never meet the dispatch lock's. */
  private locked<R>(dedupeKey: string, fn: (client: PoolClient) => Promise<R>): Promise<R> {
    return withTransaction(this.pool, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(513, hashtext($1))", [dedupeKey]);
      return fn(client);
    });
  }
}
