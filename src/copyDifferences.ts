import type { Pool } from "pg";
import type { AnomalyCandidate } from "./anomaly";
import { logFailure } from "./failureDetail";
import { UpstreamCallError, type CopyDifference, type GameClients } from "./gameClients";

/** agent-service answers at most this many differences per read; fewer means the walk is done. */
const PAGE_SIZE = 100;

export const COPY_DIFFERENCE_ANOMALY = "copy_difference";

/** The id of the last difference this service has dealt with, durable across restarts. One row. */
export class CopyDifferenceCursor {
  constructor(private readonly pool: Pool) {}

  async get(): Promise<number | null> {
    const { rows } = await this.pool.query<{ last_id: string }>("SELECT last_id FROM copy_difference_cursor WHERE id = 1");
    return rows.length === 0 ? null : Number(rows[0].last_id);
  }

  async set(lastId: number): Promise<void> {
    await this.pool.query(
      `INSERT INTO copy_difference_cursor (id, last_id) VALUES (1, $1)
       ON CONFLICT (id) DO UPDATE SET last_id = EXCLUDED.last_id`,
      [lastId]
    );
  }
}

export interface PulledDifferences {
  candidates: AnomalyCandidate[];
  /** Moves the cursor past every row pulled. Call once the candidates were recorded or deduped. */
  commit(): Promise<void>;
}

const NOTHING: PulledDifferences = { candidates: [], commit: () => Promise.resolve() };

export const candidateOf = (d: CopyDifference): AnomalyCandidate => ({
  type: COPY_DIFFERENCE_ANOMALY,
  // The field set is part of the key: another set of fields on the same entity inside the
  // cooldown is a different finding and raises its own anomaly; the same set is deduped.
  dedupeKey: `${COPY_DIFFERENCE_ANOMALY}:${d.kind}:${d.subject}:${[...d.fields].sort().join(",")}`,
  detail: { kind: d.kind, subject: d.subject, fields: d.fields, differenceId: d.id, detectedAt: d.detectedAt },
});

/**
 * Turns what agent-service's reconcile found into anomaly candidates (meta#297).
 * Reads only agent-service's copy routes; no game request.
 *
 * The cursor is what makes this neither lose nor repeat a difference:
 *  - it is durable, so a restart carries on where it was;
 *  - it moves past every pulled row once the caller has recorded or deduped the
 *    candidates, so a row the dedupe cooldown suppressed does not come back;
 *  - on the first start it begins at agent-service's newest id, so differences
 *    from before this service saw the copy raise nothing;
 *  - an agent-service whose newest id is below the cursor (its table was
 *    recreated) resets it, else every new row would be taken for an old one.
 *
 * Any failure of a read skips the pull, silently: agent-service not deployed
 * yet, rolled back, or without a copy is not an anomaly of the fleet.
 */
export class CopyDifferenceSource {
  /** True after a failed read of the rows was logged, until one succeeds: one log per spell, not per tick. */
  private readFailing = false;

  constructor(
    private readonly clients: Pick<GameClients, "getCopyStatus" | "getCopyDifferences">,
    private readonly cursor: CopyDifferenceCursor
  ) {}

  async pull(): Promise<PulledDifferences> {
    let status;
    try {
      status = await this.clients.getCopyStatus();
    } catch {
      return NOTHING;
    }
    const stored = await this.cursor.get();
    if (stored === null || status.latestDifferenceId < stored) {
      await this.cursor.set(status.latestDifferenceId);
      return NOTHING;
    }

    const rows: CopyDifference[] = [];
    let after = stored;
    try {
      for (;;) {
        const page = await this.clients.getCopyDifferences(after);
        const fresh = page.filter((d) => d.id > after);
        rows.push(...fresh);
        if (page.length < PAGE_SIZE || fresh.length === 0) break;
        after = Math.max(...fresh.map((d) => d.id));
      }
      this.readFailing = false;
    } catch (err) {
      // Keep what was read: the cursor moves only past rows actually held. A copy
      // that is absent or has none yet is not a failure; anything else would hold
      // the cursor with nothing to say so, so it is logged once per spell.
      const absent = err instanceof UpstreamCallError && (err.status === 404 || err.status === 503);
      if (!absent && !this.readFailing) logFailure("copy_difference_read_error", err);
      if (!absent) this.readFailing = true;
    }
    if (rows.length === 0) return NOTHING;
    const last = Math.max(...rows.map((d) => d.id));
    return { candidates: rows.map(candidateOf), commit: () => this.cursor.set(last) };
  }
}
