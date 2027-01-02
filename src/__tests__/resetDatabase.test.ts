/** The reset between tests (meta#468): it leaves nothing behind, as the `TRUNCATE` before it did. */
import type { Pool } from "pg";
import { createPool, migrate } from "../db";
import { databaseUrl } from "../testSupport/databaseUrl";
import { resetDatabase } from "../testSupport/resetDatabase";

describe("resetDatabase", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
    await resetDatabase(pool);
  });
  afterAll(async () => {
    await pool.end();
  });

  it("clears the write of a transaction that had only read when the reset began", async () => {
    const leftover = await pool.connect();
    try {
      await leftover.query("BEGIN");
      await leftover.query("SELECT 1 FROM ship_task");
      const reset = { done: false };
      const resetting = resetDatabase(pool).then(() => (reset.done = true));
      const waiting = "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'";
      while (!reset.done && (await pool.query(waiting)).rowCount === 0) await new Promise((r) => setImmediate(r));

      await leftover.query("INSERT INTO ship_task (ship_symbol, phase, updated_at) VALUES ('LATE', 'TRAVEL_TO_ASTEROID', now())");
      await leftover.query("COMMIT");
      await resetting;

      expect((await pool.query("SELECT ship_symbol FROM ship_task")).rows).toEqual([]);
    } finally {
      leftover.release();
    }
  });
});
