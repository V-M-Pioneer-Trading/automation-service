import type { Pool, PoolClient } from "pg";
import { createHash } from "crypto";

/**
 * Makes "only one process drives the fleet" true across processes, not just
 * within one. The scheduler takes one key for the whole fleet, `dispatch:fleet` (meta#198).
 *
 * The scheduler's own re-entrancy guard is an in-memory boolean: it stops one
 * process overlapping itself and does nothing about a second replica. Both
 * would read the same ship list from the copy, both would drive it, and two
 * schedulers reaching `CONTRACT_PURCHASE` in the same window each dispatch a
 * purchase — the agent buys twice the goods for twice the credits, while the
 * reserve-floor check that cleared the trip only ever accounted for one of
 * them. The same shape applies to delivering and selling. Until now the only
 * thing bounding that was the deployment happening to be single-instance, and
 * nothing in the code would have told you if that changed.
 *
 * A Postgres session-level advisory lock is the right tool: it is held by a
 * connection rather than a row, so it is released automatically if the process
 * dies or the connection drops — a crashed replica cannot wedge the fleet the
 * way a lease row with an expiry would. The connection is checked out of the
 * pool for as long as the lock is held, which is why this owns a client rather
 * than borrowing one per query.
 */
export class DispatchLock {
  private client: PoolClient | null = null;
  private onLost: ((err: Error) => void) | null = null;

  constructor(private readonly pool: Pool, private readonly key: string) {}

  /** Postgres advisory locks are keyed by bigint, so the key is hashed into one. */
  private lockKey(): string {
    // Signed 64-bit range: take 63 bits and let Postgres read it as positive.
    const digest = createHash("sha1").update(this.key).digest();
    return (digest.readBigUInt64BE(0) & 0x7fffffffffffffffn).toString();
  }

  get held(): boolean {
    return this.client !== null;
  }

  /**
   * True once this process holds the lock. Already holding it is a pass, so a
   * caller can call this every tick. False means another process holds it —
   * the caller should do nothing this tick and try again on the next one,
   * which is what makes a second replica a warm standby rather than a rival.
   * One attempt per call: a database that is down is asked again by the next tick.
   */
  async acquire(): Promise<boolean> {
    if (await this.confirm()) return true;
    const client = await this.pool.connect();
    try {
      const { rows } = await client.query<{ locked: boolean }>("SELECT pg_try_advisory_lock($1) AS locked", [this.lockKey()]);
      if (!rows[0]?.locked) {
        client.release();
        return false;
      }
    } catch (err) {
      client.release(true); // destroyed: the lock may have been granted before the answer was lost
      throw err;
    }
    this.client = client;
    this.onLost = (err) => {
      this.lose(client, err);
    };
    client.on("error", this.onLost);
    return true;
  }

  /**
   * Asks the holding session itself whether it is still there (meta#424): a session that lives holds its session lock.
   * A lost connection need not have raised an error here yet. False when the lock is not held; never takes it.
   */
  async confirm(): Promise<boolean> {
    const client = this.client;
    if (client === null) return false;
    try {
      await client.query("SELECT 1");
    } catch (err) {
      this.lose(client, err);
    }
    return this.client === client;
  }

  /** The holding connection is gone: forget it and destroy it. Postgres drops the lock with the session. */
  private lose(client: PoolClient, err: unknown): void {
    if (this.client !== client) return;
    this.client = null;
    console.error("automation-service: the dispatch lock connection is lost:", err);
    client.release(true);
  }

  /** Releases the lock and returns the connection. Safe to call when it was never held. */
  async release(): Promise<void> {
    const client = this.client;
    if (client === null) return;
    this.client = null;
    try {
      await client.query("SELECT pg_advisory_unlock($1)", [this.lockKey()]);
    } catch {
      // Destroyed, never pooled again still locked (meta#424): ending the session drops the lock.
      client.release(true);
      return;
    }
    if (this.onLost !== null) client.removeListener("error", this.onLost);
    client.release();
  }
}
