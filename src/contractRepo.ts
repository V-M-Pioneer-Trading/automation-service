import type { Pool, PoolClient, QueryResultRow } from "pg";
import type { Clock } from "./clock";
import type { SeenPrice } from "./contractFigures";
import type { Contract, ShipSnapshot } from "./gameClients";
import { legFuel } from "./routeCost";
import { committedContractSpend, paymentAhead, priceLimitOf } from "./scoring";
import type { RestFigures } from "./contractFigures";
import { CONSTRUCTION_BUYING, NO_OPEN_PURCHASE, openBuySpend, TRADE_BUYING } from "./tradeNote";

export type ContractStatus = "declined" | "accepted" | "assigned" | "fulfilled";

export interface ContractRecord {
  contractId: string;
  tradeSymbol: string;
  destinationWaypoint: string;
  unitsRequired: number;
  totalPayment: number;
  status: ContractStatus;
  /** The deterministic evaluation's expected profit (payment - procurement - travel), fixed at evaluation time from the discovering ship's position: the baseline the planner adjusts per ship (meta#321). */
  expectedProfit: number;
  /** The evaluation's estimated hours to complete one full cycle — feeds the planner's score alongside mining. */
  cycleHours: number;
  /** The discovering ship's route distance, frozen at evaluation: the baseline for each ship's own distance, and the cycle-time input under the current model. */
  travelDistance: number;
  procurementMarket: string | null;
  /** An operator accepted it by hand (meta#193): the planner prefers it to mining and scouting, the floor still applies. */
  operatorAccepted: boolean;
  /** Declined for the reserve floor alone (meta#472); absent otherwise, and on rows from before. */
  declineReason?: "reserve-floor";
  /** The newest stored price read behind the last evaluation (meta#463); absent on rows from before. */
  pricesReadAt?: Date;
  /** Every good ever bought for it (meta#607); absent when nothing was. */
  goodsSpent?: number;
  /** The part of `totalPayment` paid on fulfilling (meta#607); missing on rows from before. */
  onFulfilled?: number;
  /** Set once the figures are those of the rest (meta#607): the units still to buy they were judged over. */
  restUnits?: number;
  /** Prices seen on the spot, by market (meta#607). */
  seenPrices?: Record<string, SeenPrice>;
  /** Set while the contract is put off: no market made it worth finishing. */
  putOffAt?: Date;
  /** The game's deadline, as the stored copy said it: filled in for a decision, never a column. */
  deadline?: string;
}

/** What a put-off contract is taken up again with. */
export type TakeUp = Pick<ContractRecord, "procurementMarket" | "expectedProfit" | "travelDistance" | "cycleHours" | "restUnits">;

/**
 * One row per contract this agent has ever seen. Recording the evaluation
 * decision here means a contract is never re-evaluated or re-accepted once
 * decided — discovery only has to diff against `SELECT contract_id` on every tick.
 */
export class ContractRepo {
  // Pool | PoolClient (not just Pool) so callers can pass a transaction's
  // checked-out client (see transaction.ts) to make this write part of a
  // larger atomic transaction (meta#30).
  constructor(private pool: Pool | PoolClient, private clock: Clock) {}

  async knownIds(): Promise<Set<string>> {
    const { rows } = await this.pool.query<{ contract_id: string }>("SELECT contract_id FROM contract");
    return new Set(rows.map((r) => r.contract_id));
  }

  async record(record: ContractRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO contract
         (contract_id, trade_symbol, destination_waypoint, units_required, total_payment, status,
          expected_profit, cycle_hours, travel_distance, procurement_market, evaluated_at, operator_accepted, decline_reason, on_fulfilled, prices_read_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       ON CONFLICT (contract_id) DO NOTHING`,
      [
        record.contractId,
        record.tradeSymbol,
        record.destinationWaypoint,
        record.unitsRequired,
        record.totalPayment,
        record.status,
        record.expectedProfit,
        record.cycleHours,
        record.travelDistance,
        record.procurementMarket,
        this.clock.now(),
        record.operatorAccepted,
        record.declineReason ?? null,
        record.onFulfilled ?? null,
        record.pricesReadAt ?? null,
      ]
    );
  }

  /** A later evaluation of a declined offer (meta#463), with the status it ends in. False when the row is no longer `declined`. */
  async reevaluate(record: ContractRecord): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE contract SET status = $2, units_required = $3, expected_profit = $4, cycle_hours = $5, travel_distance = $6,
              procurement_market = $7, decline_reason = $8, prices_read_at = $9, evaluated_at = $10
        WHERE contract_id = $1 AND status = 'declined'`,
      [
        record.contractId,
        record.status,
        record.unitsRequired,
        record.expectedProfit,
        record.cycleHours,
        record.travelDistance,
        record.procurementMarket,
        record.declineReason ?? null,
        record.pricesReadAt ?? null,
        this.clock.now(),
      ]
    );
    return rowCount === 1;
  }

  async setStatus(contractId: string, status: ContractStatus): Promise<void> {
    await this.pool.query(`UPDATE contract SET status = $2 WHERE contract_id = $1`, [contractId, status]);
  }

  /**
   * Hands an assigned contract back to the pool when its ship is taken by hand
   * (meta#191): `accepted` again, so another assignment can take it, and owing
   * `unitsDelivered` fewer units. `units_required` is what was still owed at
   * discovery (contractDiscovery.ts), and the next task starts its own
   * `unitsDelivered` at 0, so without this it would buy and deliver again what
   * the dropped task already delivered. Only an `assigned` row is touched: a
   * fulfilled contract stays fulfilled.
   */
  async release(contractId: string, unitsDelivered: number): Promise<void> {
    await this.pool.query(
      `UPDATE contract SET status = 'accepted', units_required = GREATEST(units_required - $2, 0)
       WHERE contract_id = $1 AND status = 'assigned'`,
      [contractId, unitsDelivered]
    );
  }

  /** Counts what a purchase cost against the contract (meta#607). Only ever adds. */
  async addGoodsSpent(contractId: string, credits: number, rest?: RestFigures): Promise<void> {
    // An answer without a figure must not fail the save of the purchase it came with.
    if (!Number.isFinite(credits)) return;
    await this.pool.query("UPDATE contract SET goods_spent = goods_spent + $2 WHERE contract_id = $1", [contractId, Math.max(0, Math.ceil(credits))]);
    // With the money or not at all: from now on the row's figures are those of the rest.
    if (rest !== undefined) await this.setRest(contractId, rest);
  }

  /** The figures of the rest of a contract with goods bought (meta#607), from `resultAt`. */
  async setRest(contractId: string, rest: RestFigures): Promise<void> {
    if (!Number.isFinite(rest.expectedProfit)) return;
    await this.pool.query("UPDATE contract SET expected_profit = $2, rest_units = $3, travel_distance = $4 WHERE contract_id = $1", [
      contractId,
      rest.expectedProfit,
      rest.restUnits,
      rest.travelDistance,
    ]);
  }

  /**
   * Takes an accepted contract for a ship (meta#279) and returns the row as it is
   * now, or null when it is no longer `accepted`. The planner picked it from a
   * read made before the assignment transaction, and a refresh (or another ship)
   * can change the row in between: an unguarded status write would put a row
   * fulfilled by hand back to work. The task is built from the returned row, so
   * it opens with the units owed at claim time.
   */
  async claim(contractId: string, takeUp?: TakeUp): Promise<ContractRecord | null> {
    const { rows } = await this.pool.query<ContractRow>(
      `UPDATE contract SET status = 'assigned', put_off_at = NULL, put_off_loss = NULL,
              procurement_market = COALESCE($2, procurement_market), expected_profit = COALESCE($3, expected_profit),
              travel_distance = COALESCE($4, travel_distance), cycle_hours = COALESCE($5, cycle_hours),
              rest_units = CASE WHEN $2::text IS NULL THEN rest_units ELSE $6::int END
        WHERE contract_id = $1 AND status = 'accepted' AND ${NO_OPEN_PURCHASE} RETURNING *`,
      [contractId, takeUp?.procurementMarket ?? null, takeUp?.expectedProfit ?? null, takeUp?.travelDistance ?? null, takeUp?.cycleHours ?? null, takeUp?.restUnits ?? null]
    );
    return rows.length === 0 ? null : rowToRecord(rows[0]);
  }

  /** Keeps what a market asked on the spot (meta#607); the latest sight of a market replaces the one before. */
  async recordSeenPrice(contractId: string, waypoint: string, seen: SeenPrice): Promise<void> {
    await this.pool.query(
      `UPDATE contract SET seen_prices = COALESCE(seen_prices, '{}'::jsonb) || jsonb_build_object($2::text, $3::jsonb) WHERE contract_id = $1`,
      [contractId, waypoint, JSON.stringify(seen)]
    );
  }

  /** Where the rest of an assigned contract is bought from now on (meta#607). */
  async changeMarket(contractId: string, to: TakeUp): Promise<void> {
    await this.pool.query(
      `UPDATE contract SET procurement_market = $2, expected_profit = $3, travel_distance = $4, cycle_hours = $5, rest_units = $6 WHERE contract_id = $1`,
      [contractId, to.procurementMarket, to.expectedProfit, to.travelDistance, to.cycleHours, to.restUnits ?? null]
    );
  }

  /** Marks a released contract put off (meta#607): it stays accepted. False when it already was. */
  async putOff(contractId: string, loss: number): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE contract SET put_off_at = $2, put_off_loss = $3 WHERE contract_id = $1 AND status = 'accepted' AND put_off_at IS NULL`,
      [contractId, this.clock.now(), Math.ceil(loss)]
    );
    return rowCount === 1;
  }

  /**
   * The game fulfilled an `assigned` contract by hand (meta#304). Guarded on `assigned`: false when the row moved
   * on, so the caller writes nothing else.
   */
  async settleAssigned(contractId: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(`UPDATE contract SET status = 'fulfilled' WHERE contract_id = $1 AND status = 'assigned'`, [contractId]);
    return rowCount === 1;
  }

  /** Lowers what an `assigned` contract owes after a hand delivery (meta#304); never raises it. False when nothing changed. */
  async lowerOwedWhileAssigned(contractId: string, unitsRequired: number): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE contract SET units_required = $2 WHERE contract_id = $1 AND status = 'assigned' AND units_required > $2`,
      [contractId, unitsRequired]
    );
    return rowCount === 1;
  }

  /**
   * Refreshes what is owed on known `accepted` contracts from the game's own
   * count (meta#279): the operator can deliver or fulfil by hand, which this
   * service never sees otherwise. A plain function over a contract list, so a
   * later source for the list (meta#297) changes the caller only.
   *
   * Monotonic: the game's remaining units only fall, so a snapshot read before
   * a release can never raise the number, and nothing is written when nothing
   * changed. `assigned` rows are never touched: the running task counts its own
   * `unitsDelivered` against `units_required`, so an overwrite would count the
   * same units twice. Tracks only the first deliverable, like `toRecord`. Returns the ids of the `declined` rows it
   * promoted to accepted (or fulfilled), so the caller logs them.
   */
  async refreshFromGame(offered: Contract[]): Promise<string[]> {
    const promoted: string[] = [];
    for (const contract of offered) {
      // A `declined` row the game shows accepted (meta#193): accepted by hand past this service (the old Accept button,
      // a press whose answer was lost, a standby replica). Recorded as an operator's accept, with no game call. Before
      // the units refresh below, so the promoted row owes what is left.
      if (contract.accepted && (await this.markOperatorAccepted(contract.id, contract.fulfilled ? "fulfilled" : "accepted"))) {
        promoted.push(contract.id);
      }
      // A row from before meta#607 learns what is paid on fulfilling.
      await this.pool.query(`UPDATE contract SET on_fulfilled = $2 WHERE contract_id = $1 AND on_fulfilled IS NULL`, [
        contract.id,
        contract.terms.payment.onFulfilled,
      ]);
      // `.at(0)`, unlike `[0]`, is typed as possibly absent, which an empty `deliver` list is.
      const deliverable = contract.terms.deliver.at(0);
      if (deliverable === undefined) continue;
      await this.pool.query(
        `UPDATE contract SET units_required = $2 WHERE contract_id = $1 AND status = 'accepted' AND units_required > $2`,
        [contract.id, deliverable.unitsRequired - deliverable.unitsFulfilled]
      );
      if (contract.fulfilled) {
        await this.pool.query(`UPDATE contract SET status = 'fulfilled' WHERE contract_id = $1 AND status = 'accepted'`, [contract.id]);
      }
    }
    return promoted;
  }

  /** The row under a write lock, held until the caller's transaction ends (the press, meta#193); null when there is none. */
  async getForUpdate(contractId: string): Promise<ContractRecord | null> {
    const { rows } = await this.pool.query<ContractRow>(`SELECT * FROM contract WHERE contract_id = $1 FOR UPDATE`, [contractId]);
    return rows.length === 0 ? null : rowToRecord(rows[0]);
  }

  /**
   * Records an operator's accept: guarded on `declined`, so it is true only for the writer that changed the row, and
   * the event is appended only then (meta#193).
   */
  async markOperatorAccepted(contractId: string, status: "accepted" | "fulfilled"): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE contract SET status = $2, operator_accepted = TRUE WHERE contract_id = $1 AND status = 'declined'`,
      [contractId, status]
    );
    return rowCount === 1;
  }

  /** Every row the Contracts read starts from: declined ones (the caller keeps the offers still open) and accepted ones nobody works yet. */
  async listDecisions(): Promise<ContractRecord[]> {
    const { rows } = await this.pool.query<ContractRow>(`SELECT * FROM contract WHERE status IN ('declined', 'accepted') ORDER BY contract_id`);
    return rows.map(rowToRecord);
  }

  /** Ids of the rows that were accepted and not yet fulfilled (meta#511), whatever the stored copy says. */
  async takenIds(): Promise<Set<string>> {
    const { rows } = await this.pool.query<{ contract_id: string }>(`SELECT contract_id FROM contract WHERE status IN ('accepted', 'assigned')`);
    return new Set(rows.map((r) => r.contract_id));
  }

  /**
   * Accepted contracts not yet assigned to a ship — candidates for the planner's scoring. Not one an open purchase names
   * (meta#606): a second ship would buy the same goods.
   */
  async listAccepted(): Promise<ContractRecord[]> {
    const { rows } = await this.pool.query<ContractRow>(`SELECT * FROM contract WHERE status = 'accepted' AND ${NO_OPEN_PURCHASE} ORDER BY contract_id`);
    return rows.map(rowToRecord);
  }

  /** Every accepted contract no ship works, one with an open purchase too: what the money is held back for. */
  async listUnworked(): Promise<ContractRecord[]> {
    const { rows } = await this.pool.query<ContractRow>(`SELECT * FROM contract WHERE status = 'accepted' ORDER BY contract_id`);
    return rows.map(rowToRecord);
  }

  /**
   * What the tasks of the ships in `fleet` have yet to spend, for the reserve floor: open purchases, construction
   * cycles, the unspent budget of a trade that may still buy (meta#483), and the contract tasks (meta#198): every
   * `assigned` row whose ship's task works it in any phase before `CONTRACT_FULFILL`. Units still to buy = owed
   * minus held: owed is `contract.units_required - ship_task.units_delivered` (meta#279: the row owns the units owed,
   * the task counts what it delivered against them), held is the contract good in that ship's cargo from its snapshot,
   * capped at owed (bought and paid for, so already out of the copy's balance). So this trip's purchase and every later
   * trip stay reserved, also while trip 1 travels and delivers, and goods already aboard do not count twice. A row whose
   * ship is not in `fleet` (a scrapped ship's orphan, whose task the next live tick ends, meta#372) reserves nothing.
   * shortcut: the fuel and refuel spends of mining and scout tasks in flight are not reserved (accepted on meta#198: small,
   * judged per target, no stored per-task cost); upgrade if the floor is ever breached by them.
   */
  /**
   * Money a purchase already sent may have taken without an answer: the open trade notes (meta#606), but not those of
   * `reserved` ships' assigned contracts, and a ship order that is `buying` or `unclear` (meta#518). Part of
   * `committedSpend`, and what a contract's own buy step holds back. Nothing else may put these together.
   */
  async openPurchases(reserved: readonly string[] = []): Promise<number> {
    const noted = await openBuySpend(this.pool, reserved);
    const { rows } = await this.pool.query<{ shown_price: number }>("SELECT shown_price FROM ship_order WHERE state IN ('buying', 'unclear')");
    return rows.reduce((sum, row) => sum + priceLimitOf(row.shown_price), noted);
  }

  async committedSpend(
    fleet: readonly (Pick<ShipSnapshot, "symbol" | "cargo"> & { nav?: Pick<ShipSnapshot["nav"], "flightMode"> })[],
    fuelPrice = 0
  ): Promise<number> {
    // meta#606: the money of an open purchase is held back too, whoever's it is.
    let open = await this.openPurchases(fleet.map((s) => s.symbol));
    if (fleet.length === 0) return open;
    const ships = new Map(fleet.map((s) => [s.symbol, s]));
    // meta#589: what the construction cycles have still to buy.
    const building = await this.pool.query<{ ship_symbol: string; trade_symbol: string; construction_units: number; construction_price: number }>(
      `SELECT ship_symbol, trade_symbol, construction_units, construction_price FROM ship_task
        WHERE task_kind = 'construction' AND phase = ANY($2) AND ship_symbol = ANY($1)
          AND construction_units IS NOT NULL AND construction_price IS NOT NULL`,
      [[...ships.keys()], CONSTRUCTION_BUYING]
    );
    for (const row of building.rows) {
      const held = ships.get(row.ship_symbol)?.cargo.inventory.find((i) => i.symbol === row.trade_symbol)?.units ?? 0;
      open += Math.max(0, row.construction_units - held) * row.construction_price;
    }
    // meta#483: what the trades may still spend.
    const trading = await this.pool.query<{ left: string | number }>(
      `SELECT COALESCE(SUM(GREATEST((trade->>'budget')::float8 - (trade->>'spent')::float8, 0)), 0) AS left FROM ship_task
        WHERE task_kind = 'trade' AND phase = ANY($2) AND ship_symbol = ANY($1)`,
      [[...ships.keys()], TRADE_BUYING]
    );
    open += Number(trading.rows[0].left);
    const { rows } = await this.pool.query<{
      ship_symbol: string;
      trade_symbol: string;
      total_payment: string | number;
      expected_profit: string | number;
      units_required: number;
      units_delivered: number;
      travel_distance: string | number;
      on_fulfilled: string | number | null;
      rest_units: number | null;
    }>(
      `SELECT t.ship_symbol, c.trade_symbol, c.total_payment, c.expected_profit, c.units_required, t.units_delivered, c.travel_distance, c.on_fulfilled, c.rest_units
         FROM contract c JOIN ship_task t ON t.contract_id = c.contract_id
        WHERE c.status = 'assigned' AND t.task_kind = 'contract' AND t.phase <> 'CONTRACT_FULFILL' AND t.ship_symbol = ANY($1)`,
      [[...ships.keys()]]
    );
    return open + committedContractSpend(
      rows.map((r) => {
        const owed = r.units_required - r.units_delivered;
        const ship = ships.get(r.ship_symbol);
        // meta#545: the row is priced at CRUISE; a ship whose mode burns more over the same way reserves that too.
        const distance = Number(r.travel_distance);
        const extraFuel = distance > 0 ? Math.max(0, legFuel(ship?.nav?.flightMode, distance) - distance) : 0;
        const held = ship?.cargo.inventory.find((i) => i.symbol === r.trade_symbol)?.units ?? 0;
        return {
          totalPayment: paymentAhead({
            totalPayment: Number(r.total_payment),
            ...(r.on_fulfilled === null ? {} : { onFulfilled: Number(r.on_fulfilled) }),
            ...(r.rest_units === null ? {} : { restUnits: r.rest_units }),
          }),
          expectedProfit: Number(r.expected_profit) - extraFuel * fuelPrice,
          // A figure of the rest was judged over its own units, not over every unit the row owes.
          unitsRequired: r.rest_units === null || r.rest_units === 0 ? r.units_required : r.rest_units,
          unitsToBuy: owed - Math.min(held, owed),
        };
      })
    );
  }

  async get(contractId: string): Promise<ContractRecord | null> {
    const { rows } = await this.pool.query<ContractRow>(`SELECT * FROM contract WHERE contract_id = $1`, [contractId]);
    return rows.length === 0 ? null : rowToRecord(rows[0]);
  }
}

interface ContractRow extends QueryResultRow {
  contract_id: string;
  trade_symbol: string;
  destination_waypoint: string;
  units_required: number;
  total_payment: string | number;
  status: ContractStatus;
  expected_profit: string | number;
  cycle_hours: string | number;
  travel_distance: string | number | null;
  procurement_market: string | null;
  operator_accepted: boolean;
  decline_reason: "reserve-floor" | null;
  prices_read_at: Date | null;
  goods_spent: string | number;
  on_fulfilled: string | number | null;
  seen_prices: Record<string, SeenPrice> | null;
  put_off_at: Date | null;
  rest_units: number | null;
}

function rowToRecord(row: ContractRow): ContractRecord {
  return {
    contractId: row.contract_id,
    tradeSymbol: row.trade_symbol,
    destinationWaypoint: row.destination_waypoint,
    unitsRequired: row.units_required,
    totalPayment: Number(row.total_payment),
    status: row.status,
    expectedProfit: Number(row.expected_profit),
    cycleHours: Number(row.cycle_hours),
    travelDistance: Number(row.travel_distance ?? 0),
    procurementMarket: row.procurement_market,
    operatorAccepted: row.operator_accepted,
    ...(row.decline_reason === null ? {} : { declineReason: row.decline_reason }),
    ...(row.prices_read_at === null ? {} : { pricesReadAt: row.prices_read_at }),
    ...(Number(row.goods_spent) === 0 ? {} : { goodsSpent: Number(row.goods_spent) }),
    ...(row.seen_prices === null ? {} : { seenPrices: row.seen_prices }),
    ...(row.on_fulfilled === null ? {} : { onFulfilled: Number(row.on_fulfilled) }),
    ...(row.rest_units === null ? {} : { restUnits: row.rest_units }),
    ...(row.put_off_at === null ? {} : { putOffAt: row.put_off_at }),
  };
}
