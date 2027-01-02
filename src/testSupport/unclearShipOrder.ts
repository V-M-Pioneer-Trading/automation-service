import type { Pool } from "pg";

/**
 * A ship purchase whose answer is still out (meta#518), for the suites of the other things that spend: up to 10 % above
 * `shownPrice` may be gone. Sent far ahead, so no reconcile settles it.
 */
export async function unclearShipOrder(pool: Pool, shownPrice: number): Promise<void> {
  await pool.query(
    `INSERT INTO ship_order (id, stamp, state, ship_type, yard, shown_price, asked_at, sent_at, fleet_before)
     VALUES (1, 1, 'unclear', 'SHIP_MINING_DRONE', 'X1-TEST-YARD', $1, '2099-01-01', '2099-01-01', '{}')`,
    [shownPrice]
  );
}
