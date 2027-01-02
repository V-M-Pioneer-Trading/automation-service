import type { Pool } from "pg";

/**
 * Returns the database to a known state between tests.
 *
 * Every test file shares one Postgres (that's why jest pins `maxWorkers: 1`),
 * so anything one file leaves behind is another file's mystery failure. This
 * exists because that kept happening: files truncated different subsets of
 * tables, and only some reset knobs — so a test's outcome could depend on which
 * file ran before it.
 *
 * Clearing every state table here, in one place, means adding a table to
 * db.ts only needs adding it to this list, not remembering to update eight
 * `beforeEach` blocks.
 */
const STATE_TABLES = [
  "event_log",
  "ship_task",
  "anomaly",
  "anomaly_acknowledgement",
  "market_intel",
  "contract",
  "contract_request",
  "ship_order",
  "mining_observation",
  "travel_observation",
  "flight_observation",
  "dwell_observation",
  "autopilot_state",
  "maintenance_progress",
  "copy_difference_cursor",
  "universe_reset",
  "construction_setting",
  "construction_sample, construction_block",
];

export interface ResetOptions {
  /**
   * Scouting competes for assignments by default, so a test about mining or
   * contracts can otherwise find its ship flying off to price a market. Tests
   * that aren't about scouting should leave this false and say so; a test that
   * wants scouting enables it explicitly.
   */
  enableScouting?: boolean;
}

export async function resetDatabase(pool: Pool, options: ResetOptions = {}): Promise<void> {
  // DELETE, not TRUNCATE (meta#468): a TRUNCATE writes and syncs new files for every table and index, full or empty, which
  // was 45 ms a test and 170 ms on a busy machine against 2 and 6. The lock is the one TRUNCATE takes: a transaction still
  // open on a table, even one that has only read it, is waited for and what it writes is cleared, not left to the next test. One query string is one transaction. An autovacuum in the way
  // of the lock is cancelled after `deadlock_timeout`, a second by default, so the reset shortens it for itself.
  const tables = STATE_TABLES.join(", ").split(", ");
  await pool.query(`
    SELECT set_config('deadlock_timeout', '20ms', true);
    LOCK TABLE ${tables.join(", ")} IN ACCESS EXCLUSIVE MODE;
    ${tables.map((table) => `DELETE FROM ${table};`).join("\n    ")}
    SELECT setval(format('%I.%I', schemaname, sequencename)::regclass, 1, false)
      FROM pg_sequences WHERE schemaname = current_schema();
  `);
  await pool.query("UPDATE knob SET value = default_value");
  if (options.enableScouting !== true) {
    await pool.query("UPDATE knob SET value = 0 WHERE name = 'scout.creditsPerRefresh'");
  }
}

/** For suites whose figures were worked out with fuel at 5 a unit of distance, the prior before meta#463. */
export async function fuelAtFive(pool: Pool): Promise<void> {
  await pool.query("UPDATE knob SET value = 5 WHERE name = 'fuel.creditsPerUnitDistancePrior'");
}
