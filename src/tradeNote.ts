/**
 * @file The note of a trade (meta#606): written before a purchase or a sale is sent, open until it is known whether the
 * trade happened. While it is open its ship sends nothing (`tradeGate.ts`).
 *
 * This is the only writer of `ship_task.trade_note`. The column is not on `ShipTaskRepo.save()`'s list and `idleTask`
 * does not know it, so it survives every save, abort, take, new task and restart. meta#483 and meta#589 read it and
 * write none of their own.
 */

import type { Pool, PoolClient } from "pg";
import { UpstreamCallError, type ShipSnapshot } from "./gameClients";
import { isUnreconciled } from "./reconcileSettle";

/** `supply`: goods given to a construction site (meta#589). No money, but its answer gets lost the same way. */
export type TradeAction = "buy" | "sell" | "supply";

export interface TradeNote {
  action: TradeAction;
  good: string;
  units: number;
  /** The market. */
  waypoint: string;
  /** Units of the good aboard before the call. */
  heldBefore: number;
  /** Price per unit seen before the call. */
  price: number | null;
  contractId: string | null;
  cycleId: string | null;
  /** Units are still to be bought after this batch. */
  more: boolean;
  /** ISO time just before the call. */
  sentAt: string;
  /** A success came back and the task that knows it was saved. */
  answered: boolean;
  /** The ship was manual at some time since `sentAt`: a hand may have moved the hold. */
  takenByHand: boolean;
  /** Where the wait's limit counts from again: its last alert, or the ship's hand-back to the autopilot since. */
  alertedAt: string | null;
}

/** What became of a trade, judged from the stored copy. */
export interface Settlement {
  happened: boolean;
  units: number;
}

type Db = Pool | PoolClient;

/**
 * How long an armed autopilot waits on an unclear trade before it reports it, fixed. A reconcile runs every few minutes,
 * so half an hour means something is wrong that waiting will not mend.
 */
export const TRADE_UNCLEAR_LIMIT_MS = 30 * 60_000;

/**
 * Writes the note of a trade about to be sent. False, with nothing written, when the ship has one open: then nothing may
 * be sent. `takenByHand` is read from the row in the same statement, so a take that committed before it counts.
 */
export async function writeTradeNote(db: Db, shipSymbol: string, note: Omit<TradeNote, "answered" | "takenByHand" | "alertedAt">): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE ship_task SET trade_note = $2::jsonb || jsonb_build_object('answered', false, 'takenByHand', manual, 'alertedAt', NULL)
      WHERE ship_symbol = $1 AND trade_note IS NULL`,
    [shipSymbol, note]
  );
  return rowCount === 1;
}

async function setField(db: Db, shipSymbol: string, field: "answered" | "takenByHand" | "alertedAt", value: boolean | string): Promise<void> {
  await db.query(`UPDATE ship_task SET trade_note = jsonb_set(trade_note, ARRAY[$2::text], $3::jsonb) WHERE ship_symbol = $1 AND trade_note IS NOT NULL`, [
    shipSymbol,
    field,
    JSON.stringify(value),
  ]);
}

export const answerTradeNote = (db: Db, shipSymbol: string): Promise<void> => setField(db, shipSymbol, "answered", true);
/** In the transaction of every manual take. */
export const markTakenByHand = (db: Db, shipSymbol: string): Promise<void> => setField(db, shipSymbol, "takenByHand", true);
/** Restarts the wait's limit: at an alert, and at a hand-back. */
export const markAlerted = (db: Db, shipSymbol: string, at: Date): Promise<void> => setField(db, shipSymbol, "alertedAt", at.toISOString());

export async function clearTradeNote(db: Db, shipSymbol: string): Promise<void> {
  await db.query(`UPDATE ship_task SET trade_note = NULL WHERE ship_symbol = $1`, [shipSymbol]);
}

export async function readTradeNote(db: Db, shipSymbol: string): Promise<TradeNote | null> {
  const { rows } = await db.query<{ trade_note: TradeNote | null }>(`SELECT trade_note FROM ship_task WHERE ship_symbol = $1`, [shipSymbol]);
  return rows.at(0)?.trade_note ?? null;
}

export async function listTradeNotes(db: Db): Promise<{ shipSymbol: string; note: TradeNote }[]> {
  const { rows } = await db.query<{ ship_symbol: string; trade_note: TradeNote }>(
    `SELECT ship_symbol, trade_note FROM ship_task WHERE trade_note IS NOT NULL ORDER BY ship_symbol`
  );
  return rows.map((r) => ({ shipSymbol: r.ship_symbol, note: r.trade_note }));
}

/** The phases in which a construction task's units are still to be paid. */
export const CONSTRUCTION_BUYING: readonly string[] = ["CONSTRUCTION_TRAVEL_TO_MARKET", "CONSTRUCTION_BUY"];

/** The phases in which a trading task may still buy (meta#483): the rest of its budget is held back. */
export const TRADE_BUYING: readonly string[] = ["TRADE_TRAVEL_TO_BUY", "TRADE_BUY"];

/**
 * The money of the unclear purchases, for the reserve floor: the stored balance may not have paid them yet. An answered
 * purchase is paid from the balance already, though its note stays open until the ship's next step. A purchase with
 * no price seen counts at its contract's estimate. `reserved` names the ships whose `assigned` contract already holds
 * its owed units back (`ContractRepo.committedSpend`): their own purchase is not counted twice.
 */
export async function openBuySpend(db: Db, reserved: readonly string[] = []): Promise<number> {
  const { rows } = await db.query<{ spend: string | number }>(
    `SELECT COALESCE(SUM((t.trade_note->>'units')::float8 * COALESCE(
              (t.trade_note->>'price')::float8,
              ((CASE WHEN c.rest_units IS NULL THEN c.total_payment ELSE COALESCE(c.on_fulfilled, c.total_payment) END) - c.expected_profit)
                / NULLIF(COALESCE(NULLIF(c.rest_units, 0), c.units_required), 0),
              0)), 0) AS spend
       FROM ship_task t LEFT JOIN contract c ON c.contract_id = t.trade_note->>'contractId'
      WHERE t.trade_note->>'action' = 'buy'
        AND NOT (t.trade_note->>'answered')::boolean
        AND NOT (t.ship_symbol = ANY($1) AND t.task_kind = 'contract' AND t.phase <> 'CONTRACT_FULFILL'
                 AND c.status IS NOT DISTINCT FROM 'assigned' AND t.contract_id IS NOT DISTINCT FROM c.contract_id)
        AND NOT (t.ship_symbol = ANY($1) AND t.task_kind = 'construction' AND t.phase = ANY($2))
        AND NOT (t.ship_symbol = ANY($1) AND t.task_kind = 'trade' AND t.phase = ANY($3))`,
    [[...reserved], CONSTRUCTION_BUYING, TRADE_BUYING]
  );
  return Number(rows[0].spend);
}

/** SQL: no open purchase names the contract of the `contract` row in hand, so another ship may take it. */
export const NO_OPEN_PURCHASE = `NOT EXISTS (SELECT 1 FROM ship_task t WHERE t.trade_note->>'action' = 'buy' AND t.trade_note->>'contractId' = contract.contract_id)`;

export const heldOf = (ship: ShipSnapshot, good: string): number => ship.cargo.inventory.find((i) => i.symbol === good)?.units ?? 0;

const moved = (note: TradeNote, ship: ShipSnapshot): number =>
  (heldOf(ship, note.good) - note.heldBefore) * (note.action === "buy" ? 1 : -1);

/** The hold moved by exactly the units sent, and no hand was on the ship: it happened. */
export const settledByHold = (note: TradeNote, ship: ShipSnapshot): Settlement | null =>
  !note.takenByHand && moved(note, ship) === note.units ? { happened: true, units: note.units } : null;

/**
 * A reconcile settled after the call, so the hold is the truth, whatever it says. `lastReconciledAt` must have been read
 * BEFORE the ship: the other order can pair an old hold with a new reconcile time.
 */
export function settledByReconcile(note: TradeNote, ship: ShipSnapshot, lastReconciledAt: string | null): Settlement | null {
  if (isUnreconciled(new Date(note.sentAt), lastReconciledAt)) return null;
  const units = Math.min(note.units, Math.max(0, moved(note, ship)));
  return { happened: units > 0, units };
}

/** Network codes of a connection that was never made. */
const NEVER_SENT: ReadonlySet<string> = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

/**
 * True where the failure proves the game did not carry the trade out: a refusal, a 429 (the gateway's bucket or the
 * game's), or a request that never left. Everything else is unclear: a timeout, any 5xx, 408, 425, a reset connection,
 * an unreadable answer, our own error.
 */
export function isSurelyRefused(err: unknown): boolean {
  if (!(err instanceof UpstreamCallError)) return false;
  if (err.kind === "rejected" || err.kind === "denied" || err.kind === "malformed" || err.kind === "credentials") return true;
  if (err.status === 429 || err.notSent === true) return true;
  const code = (err.cause as { cause?: { code?: unknown } } | undefined)?.cause?.code;
  return typeof code === "string" && NEVER_SENT.has(code);
}
