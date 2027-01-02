/**
 * @file A **confirmed cycle** (meta#484): in shadow the operator confirms one cycle of one ship, and the scheduler
 * drives that ship until it ends.
 *
 * **Running lives in process memory** (`ConfirmedCycles`), filled by whoever started the cycle and never from the
 * database, so a restart forgets it by construction: nothing runs after a restart without a new press. The rest is
 * three columns of `ship_task`, written only here (never by `save()` or `recordFailure()`):
 *
 * - `confirmed_cycle`: the cycle's identity while a confirmed cycle is not over.
 * - `confirm_stamp`: raised at every start, continuation and end; with `r` while running, the evaluation's `stamp`.
 * - `bought_cycle`: the identity a purchase was sent for, written before the send.
 */
import type { Pool, PoolClient } from "pg";
import type { AutopilotMode } from "./autopilotState";
import type { Clock } from "./clock";
import { EventLog } from "./eventLog";
import { ShipTaskRepo, type TaskKind } from "./shipTaskRepo";

export type CycleOutcome = "completed" | "failed" | "taken" | "replaced" | "taken-over-by-live" | "ship-gone" | "out-of-range" | "universe-reset";

/** What makes two presses the same one. */
export interface PressIdentity {
  kind: TaskKind;
  target: string;
  stamp: string;
}

/** The register of running cycles: ship to the cycle identity its press started. */
export class ConfirmedCycles {
  private readonly running = new Map<string, { cycle: string; press: PressIdentity | null }>();
  // The open ship order (meta#518), kept here because it ends where the cycles do: abort, arming Live, a restart.
  private order: { stamp: number; mode: AutopilotMode } | null = null;

  openOrder(stamp: number, mode: AutopilotMode): void {
    this.order = { stamp, mode };
  }

  /** False once the process restarted, aborted or armed Live, and under another mode than the press was made in. */
  orderAlive(stamp: number, mode: AutopilotMode | null): boolean {
    return this.order?.stamp === stamp && this.order.mode === mode;
  }

  start(shipSymbol: string, cycle: string, press: PressIdentity | null = null): void {
    this.running.set(shipSymbol, { cycle, press });
  }

  /** True when `press` is the one that started (or continued) the running cycle: a double click, two tabs, a retry. */
  repeats(shipSymbol: string, cycleId: string | null, press: PressIdentity): boolean {
    const started = this.runs(shipSymbol, cycleId) ? this.running.get(shipSymbol)?.press : null;
    return started?.kind === press.kind && started.target === press.target && started.stamp === press.stamp;
  }

  /** True only while the ship's row still carries the identity that was confirmed; `cycleId` is the row's. */
  runs(shipSymbol: string, cycleId: string | null): boolean {
    return cycleId !== null && this.running.get(shipSymbol)?.cycle === cycleId;
  }

  clear(): void {
    this.order = null;
    this.running.clear();
  }
}

/**
 * Marks the ship's task, already written and locked by the caller's transaction, as confirmed, making its cycle
 * identity when it has none. Returns that identity: register it (`ConfirmedCycles.start`) once the transaction committed.
 */
export async function startConfirmedCycle(
  client: PoolClient,
  clock: Clock,
  shipSymbol: string,
  by: { actor: string | null; continued: boolean }
): Promise<string> {
  await new ShipTaskRepo(client, clock).ensureCycle(shipSymbol);
  const { rows } = await client.query<{ cycle_id: string; task_kind: TaskKind; contract_id: string | null; asteroid_waypoint: string | null }>(
    `UPDATE ship_task SET confirmed_cycle = cycle_id, confirm_stamp = confirm_stamp + 1
     WHERE ship_symbol = $1 RETURNING cycle_id, task_kind, contract_id, asteroid_waypoint`,
    [shipSymbol]
  );
  const [row] = rows;
  await new EventLog(client, clock).append("cycle_confirmed", {
    shipSymbol,
    kind: row.task_kind,
    target: row.contract_id ?? row.asteroid_waypoint,
    cycle: row.cycle_id,
    actor: by.actor,
    continued: by.continued,
  });
  return row.cycle_id;
}

/**
 * Ends the ship's confirmed cycle, running or interrupted, on the transaction that ends or hands over its task, so each
 * `cycle_confirmed` gets exactly one end. A no-op for a ship without one.
 */
export async function endConfirmedCycle(client: PoolClient, clock: Clock, shipSymbol: string, outcome: CycleOutcome): Promise<void> {
  const { rows } = await client.query<{ confirmed_cycle: string }>(
    `SELECT confirmed_cycle FROM ship_task WHERE ship_symbol = $1 AND confirmed_cycle IS NOT NULL FOR UPDATE`,
    [shipSymbol]
  );
  if (rows.length === 0) return;
  await client.query(`UPDATE ship_task SET confirmed_cycle = NULL, confirm_stamp = confirm_stamp + 1 WHERE ship_symbol = $1`, [shipSymbol]);
  await new EventLog(client, clock).append("cycle_ended", { shipSymbol, cycle: rows[0].confirmed_cycle, outcome });
}

/** The ships with a confirmed cycle that is not over, running or interrupted. */
export async function confirmedShips(pool: Pool | PoolClient): Promise<string[]> {
  const { rows } = await pool.query<{ ship_symbol: string }>(`SELECT ship_symbol FROM ship_task WHERE confirmed_cycle IS NOT NULL ORDER BY ship_symbol`);
  return rows.map((r) => r.ship_symbol);
}

/** True when this call set the mark; false when an earlier send of this cycle had, whose outcome may be unknown. */
export async function markPurchaseSent(pool: Pool, shipSymbol: string, cycle: string | null): Promise<boolean> {
  const { rows } = await pool.query<{ fresh: boolean }>(
    `UPDATE ship_task t SET bought_cycle = $2
       FROM (SELECT bought_cycle AS old FROM ship_task WHERE ship_symbol = $1 FOR UPDATE) before
      WHERE t.ship_symbol = $1 RETURNING before.old IS DISTINCT FROM $2 AS fresh`,
    [shipSymbol, cycle]
  );
  return rows.at(0)?.fresh === true;
}

/** For an answer that proves nothing was bought. */
export async function clearPurchaseMark(pool: Pool | PoolClient, shipSymbol: string): Promise<void> {
  await pool.query(`UPDATE ship_task SET bought_cycle = NULL WHERE ship_symbol = $1`, [shipSymbol]);
}

export async function purchaseWasSent(pool: Pool, shipSymbol: string, cycle: string | null): Promise<boolean> {
  const { rows } = await pool.query(`SELECT 1 FROM ship_task WHERE ship_symbol = $1 AND bought_cycle = $2`, [shipSymbol, cycle]);
  return rows.length > 0;
}

/** The stamp of a ship: its row's counter, with `r` while the cycle runs. */
export const stampValue = (counter: number, runs: boolean): string => `${String(counter)}${runs ? "r" : ""}`;

/** What a press judged of a row, so that the write can tell whether it moved since. */
export interface JudgedRow {
  confirmStamp: number;
  cycleId: string | null;
  boughtCycle: string | null;
  confirmedCycle: string | null;
  phase: string | null;
  contractId: string | null;
  asteroidWaypoint: string | null;
}

/** A ship without a row reads as one that was just created. */
export async function readJudgedRow(pool: Pool | PoolClient, shipSymbol: string): Promise<JudgedRow> {
  const { rows } = await pool.query<JudgedRow>(
    `SELECT confirm_stamp AS "confirmStamp", cycle_id AS "cycleId", bought_cycle AS "boughtCycle", confirmed_cycle AS "confirmedCycle",
            phase, contract_id AS "contractId", asteroid_waypoint AS "asteroidWaypoint"
       FROM ship_task WHERE ship_symbol = $1`,
    [shipSymbol]
  );
  return rows.at(0) ?? { confirmStamp: 0, cycleId: null, boughtCycle: null, confirmedCycle: null, phase: null, contractId: null, asteroidWaypoint: null };
}

/** Every ship's `stamp` as it is now: opaque to a caller, and different after each start, continuation, interruption and end. */
export async function readStamps(pool: Pool, confirmed: ConfirmedCycles): Promise<(shipSymbol: string) => string> {
  const { rows } = await pool.query<{ ship_symbol: string; confirm_stamp: number; cycle_id: string | null }>(
    `SELECT ship_symbol, confirm_stamp, cycle_id FROM ship_task`
  );
  const stamps = new Map(rows.map((r) => [r.ship_symbol, stampValue(r.confirm_stamp, confirmed.runs(r.ship_symbol, r.cycle_id))]));
  return (shipSymbol) => stamps.get(shipSymbol) ?? "0";
}
