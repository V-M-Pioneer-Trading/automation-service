/**
 * @file The order of one ship (meta#518): the operator's press writes it and sends nothing, the fleet tick sends a ship
 * to the yard where none is there, judges the purchase again on a price just read, and buys. The only path of this
 * service that buys a ship.
 *
 * **Never twice.** `ship_order` has one row. `buying` is committed before the call, the call is made once and nothing
 * repeats it. No clear answer blocks every further press until a reconcile has settled after the call; the stored ships
 * then say whether a new ship is there. **Alive is memory** (`ConfirmedCycles`): abort, arming Live, a change of mode
 * and a restart end an open order, and so do two hours.
 */
import type { Pool, PoolClient } from "pg";
import type { AutopilotMode, AutopilotState, AutopilotStatus } from "./autopilotState";
import type { Clock } from "./clock";
import type { ConfirmedCycles } from "./confirmedCycles";
import { ContractDecisionError } from "./contractDecisions";
import type { ContractRepo } from "./contractRepo";
import { EventLog } from "./eventLog";
import { logFailure } from "./failureDetail";
import { CopyNotFilledError, UpstreamCallError, type ShipSnapshot, type ShipyardShip, type UnlabelledClients } from "./gameClients";
import type { Planner } from "./planner";
import { isUnreconciled } from "./reconcileSettle";
import { priceLimitOf } from "./scoring";
import { chooseDetour, onlyScouts, scoutStopOf, type DetourChoice } from "./shipDetour";
import { readShipProposal, type ProposalReason, type ShipProposal, type ShipProposalAnswer, type ShipProposalDeps } from "./shipProposal";
import { isIdle, type ShipTask, type ShipTaskRepo } from "./shipTaskRepo";
import { isSurelyRefused } from "./tradeNote";
import { inTransaction, withTransaction } from "./transaction";
import { purchaseLabel } from "./workLabel";
import { systemOf } from "./yardRead";

/** How long after the press an order may still buy, paused or not. Fixed. */
export const ORDER_TTL_MS = 2 * 60 * 60_000;

/** How long the press's write may wait for a lock or run: the lifecycle queue it holds is the abort's too. */
const WRITE_TIMEOUT = "1500ms";
/** Postgres: lock_not_available, query_canceled. */
const TIMEOUT_CODES: ReadonlySet<unknown> = new Set(["55P03", "57014"]);

/** How long after a yard or a store that did not answer it is asked again. Fixed: the read is a game call. */
export const YARD_RETRY_MS = 60_000;

export type ShipOrderState = "open" | "buying" | "unclear" | "bought" | "not-bought" | "refused" | "refused-price" | "ended";

/** Why an `ended` order bought nothing. */
export type ShipOrderReason = "interrupted" | "too-old" | "no-ship" | "ship-lost" | "not-sold" | "reserve-floor" | "payback" | "reset";

export type ShipBlock = "disarmed" | "paused" | "aborted" | "no-ship" | "order-open" | "outcome-pending";

/** Which ship of ours would be at the yard when the purchase is made. */
export interface ShipBuyer {
  state: "at-yard" | "goes" | "after-its-stop" | "none";
  shipSymbol: string | null;
  /** The ship does nothing but scout. */
  scout: boolean;
  /** From where the copy shows it, or from the end of its scout stop; null where no ship can go. */
  flightHours: number | null;
}

export interface ProposedShip extends ShipProposal {
  /** The most the yard may ask for a press on this price to buy. */
  priceLimit: number;
  buyer: ShipBuyer;
}

export interface ShipOrderView {
  state: ShipOrderState;
  reason: ShipOrderReason | null;
  shipType: string;
  yard: string;
  shownPrice: number;
  askedAt: string;
  /** The ship that was sent to the yard; null where none had to be. */
  buyer: string | null;
  /** The price read at the yard, and once bought the price paid. */
  newPrice: number | null;
  newShip: string | null;
}

export interface ShipProposalRead {
  proposal: ProposedShip | null;
  /** Set exactly when `proposal` is null. */
  reason: ProposalReason | null;
  nearest: ShipProposalAnswer["nearest"];
  /** Opaque: a press sends it back, and it works once. */
  stamp: string;
  /** True when a press of this proposal would be taken. */
  pressable: boolean;
  blocked: ShipBlock | null;
  /** The last order, whatever became of it. */
  order: ShipOrderView | null;
}

/** What a press names: the proposal as it was shown. */
export interface ShipPress {
  shipType: string;
  yard: string;
  price: number;
  stamp: string;
}

/** What the scheduler lends the keeper for one tick. */
export interface OrderTurn {
  mode: AutopilotMode;
  /** Sends the ship to the yard as an ordinary scout task; false where its row no longer allows it. */
  send: (ship: ShipSnapshot, waypoint: string, actor: string | null) => Promise<boolean>;
  /** Whether this process still holds the dispatch lock. */
  confirmLock: () => Promise<boolean>;
  /** The fleet loop was stopped: a shutdown leaves the status armed. */
  stopped: () => boolean;
  replan: () => void;
}

export interface ShipOrderDeps {
  pool: Pool;
  clock: Clock;
  clients: UnlabelledClients;
  state: AutopilotState;
  confirmed: ConfirmedCycles;
  tasks: ShipTaskRepo;
  contracts: ContractRepo;
  planner: Planner;
  nextReset: () => Date | null;
}

interface OrderRow {
  stamp: number;
  state: ShipOrderState;
  shipType: string;
  yard: string;
  shownPrice: number;
  buyer: string | null;
  actor: string | null;
  askedAt: Date;
  sentAt: Date | null;
  fleetBefore: string[] | null;
  newShip: string | null;
  newPrice: number | null;
  reason: ShipOrderReason | null;
}

interface Move {
  state: ShipOrderState;
  reason?: ShipOrderReason;
  newShip?: string;
  newPrice?: number;
}

/** The rule the yard's price fails, as the order says it. Work that pays nothing back never pays back. */
const FAILED: Partial<Record<ProposalReason, ShipOrderReason>> = {
  "reserve-floor": "reserve-floor",
  "payback-too-long": "payback",
  "no-free-work": "payback",
  "reset-too-near": "reset",
  "reset-unknown": "reset",
};

const round = (value: number): number => Math.round(value * 100) / 100;
const isAt = (ship: ShipSnapshot, waypoint: string): boolean => ship.nav.waypointSymbol === waypoint && ship.nav.status !== "IN_TRANSIT";

export class ShipOrderKeeper {
  /** The order whose yard read failed, and when to try again. */
  private retry: { stamp: number; at: number } | null = null;

  private pressing = false;

  constructor(private readonly deps: ShipOrderDeps) {}

  /**
   * The public read: the proposal, who would be at the yard, and the order. No game call. It settles an unclear order, so
   * that one settles while aborted too.
   */
  async read(): Promise<ShipProposalRead> {
    const row = await this.settle();
    // One read of the ships for the proposal and for who would be at the yard.
    let fleet: Promise<ShipSnapshot[]> | undefined;
    const getShips = (): Promise<ShipSnapshot[]> => (fleet ??= this.deps.clients.getShips());
    const answer = await readShipProposal({ ...this.proposalDeps(), clients: { ...this.deps.clients, getShips } });
    let { reason } = answer;
    let proposal: ProposedShip | null = null;
    if (answer.proposal !== null) {
      try {
        const buyer = await this.buyerOf(answer.proposal.yard, await getShips());
        proposal = { ...answer.proposal, priceLimit: priceLimitOf(answer.proposal.price), buyer };
      } catch (err) {
        if (!(err instanceof UpstreamCallError)) throw err;
        logFailure("ship_proposal_read_error", err);
        reason = "stores-unreadable";
      }
    }
    const order = row === null ? null : this.viewOf(row);
    const blocked = this.blockOf(order, proposal);
    return {
      proposal,
      reason,
      nearest: answer.nearest,
      stamp: String(row?.stamp ?? 0),
      pressable: proposal !== null && blocked === null,
      blocked,
      order,
    };
  }

  /**
   * The operator's press: writes an order and sends nothing. The 409 messages are the codes: `disarmed`, `paused`,
   * `aborted`, `already-sent` (the stamp is used, or an order is not over), `proposal-changed`, `price-changed`,
   * `no-ship`, and `busy` while another press is under way. `exclusive` is the lifecycle queue: the write falls wholly before or after an abort or an arm.
   */
  async press(press: ShipPress, actor: string | null, exclusive: <T>(fn: () => Promise<T>) => Promise<T>): Promise<ShipProposalRead> {
    // One at a time, refused rather than queued: each would hold a pool connection while it waits for the lifecycle
    // queue, and a pool full of them blocks the tick an abort drains.
    if (this.pressing) throw new ContractDecisionError(409, "busy");
    this.pressing = true;
    try {
      return await this.pressOne(press, actor, exclusive);
    } finally {
      this.pressing = false;
    }
  }

  private async pressOne(press: ShipPress, actor: string | null, exclusive: <T>(fn: () => Promise<T>) => Promise<T>): Promise<ShipProposalRead> {
    this.requireArmed();
    try {
      await this.deps.clients.getShips();
    } catch (err) {
      if (err instanceof CopyNotFilledError) throw new ContractDecisionError(503, "the stored copy does not exist yet; try again shortly");
      if (!(err instanceof UpstreamCallError)) throw err;
      logFailure("ship_proposal_read_error", err);
      throw new ContractDecisionError(502, "a store the press reads did not answer");
    }
    const shown = await this.read();
    if (shown.stamp !== press.stamp || shown.blocked === "order-open" || shown.blocked === "outcome-pending") {
      throw new ContractDecisionError(409, "already-sent");
    }
    if (shown.reason === "stores-unreadable") throw new ContractDecisionError(502, "a store the press reads did not answer");
    const { proposal } = shown;
    if (proposal?.shipType !== press.shipType || proposal.yard !== press.yard) throw new ContractDecisionError(409, "proposal-changed");
    if (proposal.price > priceLimitOf(press.price)) throw new ContractDecisionError(409, "price-changed");
    if (proposal.buyer.state === "none") throw new ContractDecisionError(409, "no-ship");
    // The lower of the two: a client naming a price above the stored one raises no limit.
    const shownPrice = Math.min(press.price, proposal.price);

    // Checked out before the queue entry: waiting for a connection must not hold up an abort.
    const client = await this.deps.pool.connect();
    try {
      await exclusive(async () => {
        const mode = this.requireArmed();
        const stamp = await inTransaction(client, (c) => this.write(c, press, shownPrice, actor));
        this.deps.confirmed.openOrder(stamp, mode);
      });
    } catch (err) {
      if (TIMEOUT_CODES.has((err as { code?: unknown }).code)) throw new ContractDecisionError(503, "the database is busy; nothing was written");
      throw err;
    } finally {
      client.release();
    }
    return await this.read();
  }

  /** The press's one write, every statement of it bounded. Returns the stamp of the new order. */
  private async write(client: PoolClient, press: ShipPress, shownPrice: number, actor: string | null): Promise<number> {
    await client.query(`SET LOCAL lock_timeout = '${WRITE_TIMEOUT}'`);
    await client.query(`SET LOCAL statement_timeout = '${WRITE_TIMEOUT}'`);
    const old = await this.load(client);
    const replaceable = old?.state !== "open" || this.lapsed(old) !== null;
    const { rows } = await client.query<{ stamp: number }>(
      `INSERT INTO ship_order (id, stamp, state, ship_type, yard, shown_price, actor, asked_at)
       VALUES (1, 1, 'open', $1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET stamp = ship_order.stamp + 1, state = 'open', ship_type = $1, yard = $2, shown_price = $3,
         actor = $4, asked_at = $5, buyer = NULL, sent_at = NULL, fleet_before = NULL, new_ship = NULL, new_price = NULL, reason = NULL
       WHERE ship_order.stamp = $6 AND ship_order.state NOT IN ('buying', 'unclear') AND (ship_order.state <> 'open' OR $7)
       RETURNING stamp`,
      [press.shipType, press.yard, shownPrice, actor, this.deps.clock.now(), Number(press.stamp), replaceable]
    );
    const written = rows.at(0)?.stamp;
    if (written === undefined) throw new ContractDecisionError(409, "already-sent");
    await new EventLog(client, this.deps.clock).append("ship_purchase_confirmed", {
      stamp: written,
      shipType: press.shipType,
      yard: press.yard,
      price: shownPrice,
      actor,
    });
    return written;
  }

  /**
   * In the transaction that drops the tasks of an old universe (meta#634): an order pressed before the reset was seen
   * ends, and buys nothing. The mark itself asks the same.
   */
  async endAtReset(client: PoolClient): Promise<void> {
    const { rows } = await client.query<{ stamp: number; yard: string; shipType: string }>(
      `UPDATE ship_order o SET state = 'ended', reason = 'interrupted' FROM universe_reset u
        WHERE o.state = 'open' AND o.asked_at < u.seen_at RETURNING o.stamp, o.yard, o.ship_type AS "shipType"`
    );
    for (const row of rows) await new EventLog(client, this.deps.clock).append("ship_purchase_ended", { ...row, reason: "interrupted" });
  }

  /**
   * The order's part of an armed tick, before the replan and the walk. Without an open order nothing is read. Returns the
   * ship that waits at the yard for a purchase still to be decided, which the walk then leaves alone. Its errors stay
   * here.
   */
  async tick(ships: ShipSnapshot[], turn: OrderTurn): Promise<string | null> {
    try {
      const row = await this.settle();
      if (row?.state !== "open") return null;
      const lapsed = this.lapsed(row);
      if (lapsed !== null) {
        await this.end(row, lapsed);
        return null;
      }
      const rows = new Map((await this.deps.tasks.listAll()).map((r) => [r.shipSymbol, r]));
      const there = ships.filter((s) => isAt(s, row.yard));
      if (there.length === 0) {
        await this.fly(row, ships, rows, turn);
        return null;
      }
      await this.buy(row, ships, turn);
      if ((await this.load(this.deps.pool))?.state !== "open") return null;
      const idle = there.filter((s) => {
        const task = rows.get(s.symbol);
        return task === undefined || (isIdle(task) && !task.manual);
      });
      return (idle.find((s) => s.symbol === row.buyer) ?? idle.at(0))?.symbol ?? null;
    } catch (err) {
      logFailure("ship_order_error", err);
      return null;
    }
  }

  /** No ship of ours is at the yard: one flight per order. */
  private async fly(row: OrderRow, ships: ShipSnapshot[], rows: ReadonlyMap<string, ShipTask>, turn: OrderTurn): Promise<void> {
    if (row.buyer !== null) {
      const task = rows.get(row.buyer);
      const onItsWay =
        task !== undefined &&
        !task.manual &&
        ships.some((s) => s.symbol === row.buyer) &&
        scoutStopOf(task) === row.yard &&
        (turn.mode === "live" || this.deps.confirmed.runs(task.shipSymbol, task.cycleId));
      if (!onItsWay) await this.end(row, "ship-lost");
      return;
    }
    const { choice } = await this.detour(row.yard, ships, rows);
    if (choice === null) {
      await this.end(row, "no-ship");
      return;
    }
    // A scout is on its way already, or finishes its stop first.
    if (choice.kind === "heading" || choice.busy) return;
    const ship = ships.find((s) => s.symbol === choice.shipSymbol);
    if (ship === undefined || !(await turn.send(ship, row.yard, row.actor))) return;
    await this.deps.pool.query("UPDATE ship_order SET buyer = $2 WHERE id = 1 AND stamp = $1 AND state = 'open'", [row.stamp, ship.symbol]);
  }

  /** A ship of ours is at the yard: one forced yard read, the rules again, the mark, the one call. */
  private async buy(row: OrderRow, ships: ShipSnapshot[], turn: OrderTurn): Promise<void> {
    const { clock, clients, pool, state, confirmed } = this.deps;
    const now = clock.now().getTime();
    if (this.retry?.stamp === row.stamp && now < this.retry.at) return;
    const again = { stamp: row.stamp, at: now + YARD_RETRY_MS };

    let entry: ShipyardShip | undefined;
    try {
      const yard = await clients.getFreshShipyard(row.yard);
      entry = yard.ships?.find((s) => s.type === row.shipType && Number.isFinite(s.purchasePrice) && s.purchasePrice > 0);
    } catch (err) {
      this.retry = again;
      logFailure("ship_order_error", err);
      return;
    }
    if (entry === undefined) {
      await this.end(row, "not-sold");
      return;
    }
    const price = entry.purchasePrice;
    if (price > priceLimitOf(row.shownPrice)) {
      await this.move(row.stamp, ["open"], { state: "refused-price", newPrice: price }, "ship_purchase_refused_price", {
        yard: row.yard,
        shipType: row.shipType,
        shownPrice: row.shownPrice,
        price,
      });
      return;
    }
    const judged = await readShipProposal(this.proposalDeps(), { yard: row.yard, entry });
    if (judged.proposal === null) {
      const failed = judged.reason === null ? undefined : FAILED[judged.reason];
      if (failed === undefined) this.retry = again;
      else await this.end(row, failed);
      return;
    }

    if (!(await turn.confirmLock())) return;
    const marked = await pool.query(
      `UPDATE ship_order SET state = 'buying', sent_at = $2, fleet_before = $3, new_price = $4 WHERE id = 1 AND stamp = $1 AND state = 'open'
         AND NOT EXISTS (SELECT 1 FROM universe_reset u WHERE u.seen_at > ship_order.asked_at) RETURNING stamp`,
      [row.stamp, clock.now(), ships.map((s) => s.symbol), price]
    );
    if (marked.rowCount !== 1) return;
    // No await between this and the call: an abort, a pause, a switch or a shutdown since the mark sends nothing.
    const go = !turn.stopped() && state.getStatus() === "armed" && state.getMode() === turn.mode && confirmed.orderAlive(row.stamp, turn.mode);
    if (!go) {
      await this.move(row.stamp, ["buying"], { state: "ended", reason: "interrupted" }, "ship_purchase_ended", { reason: "interrupted" });
      return;
    }

    const detail = { yard: row.yard, shipType: row.shipType, price };
    let symbol: unknown;
    let paid: unknown;
    try {
      const answer = await clients.forWork(purchaseLabel(row.stamp)).purchaseShip(row.shipType, row.yard);
      symbol = answer?.ship?.symbol;
      paid = answer?.transaction?.price;
      if (typeof symbol !== "string") throw new Error("the answer names no ship");
    } catch (err) {
      const request = logFailure("ship_order_error", err);
      if (isSurelyRefused(err)) {
        await this.move(row.stamp, ["buying"], { state: "refused" }, "ship_purchase_ended", { ...detail, reason: "refused", request });
      } else {
        await this.move(row.stamp, ["buying"], { state: "unclear" }, "ship_purchase_unclear", { ...detail, request });
      }
      return;
    }
    const newPrice = typeof paid === "number" ? paid : price;
    await this.move(row.stamp, ["buying"], { state: "bought", newShip: symbol, newPrice }, "ship_purchased", {
      ...detail,
      price: newPrice,
      shipSymbol: symbol,
    });
    turn.replan();
  }

  /**
   * The order, after an unclear one was looked at: once a reconcile settled 135 s after the call, the stored ships say
   * whether a new one is there (a ship bought by hand meanwhile reads the same). Nothing is sent. A row still `buying`
   * is one a process died over, or the call is under way, which no reconcile can have settled after.
   */
  private async settle(): Promise<OrderRow | null> {
    const { pool, clients } = this.deps;
    const row = await this.load(pool);
    if (row === null || (row.state !== "buying" && row.state !== "unclear") || row.sentAt === null) return row;
    try {
      // The reconcile time first, then the ships: see settledByReconcile.
      const { lastReconciledAt } = await clients.getCopyStatus();
      if (isUnreconciled(row.sentAt, lastReconciledAt)) return row;
      const ships = await clients.getShips();
      // A copy without a single ship is no evidence of anything.
      if (ships.length === 0) return row;
      const bought = ships.find((s) => !(row.fleetBefore ?? []).includes(s.symbol))?.symbol;
      const detail = { yard: row.yard, shipType: row.shipType, resolved: true };
      const from: ShipOrderState[] = ["buying", "unclear"];
      if (bought === undefined) await this.move(row.stamp, from, { state: "not-bought" }, "ship_purchase_ended", { ...detail, reason: "not-bought" });
      else await this.move(row.stamp, from, { state: "bought", newShip: bought }, "ship_purchased", { ...detail, shipSymbol: bought });
    } catch (err) {
      logFailure("ship_order_error", err);
      return row;
    }
    return await this.load(pool);
  }

  private async load(db: Pool | PoolClient): Promise<OrderRow | null> {
    const { rows } = await db.query<OrderRow>(
      `SELECT stamp, state, ship_type AS "shipType", yard, shown_price AS "shownPrice", buyer, actor, asked_at AS "askedAt",
              sent_at AS "sentAt", fleet_before AS "fleetBefore", new_ship AS "newShip", new_price AS "newPrice", reason
         FROM ship_order WHERE id = 1`
    );
    return rows.at(0) ?? null;
  }

  /** One change of the order with its event, only while it is still in one of `from`. */
  private async move(stamp: number, from: ShipOrderState[], to: Move, event: string, detail: Record<string, unknown>): Promise<void> {
    const { pool, clock } = this.deps;
    await withTransaction(pool, async (client) => {
      const { rowCount } = await client.query(
        `UPDATE ship_order SET state = $3, reason = $4, new_ship = COALESCE($5, new_ship), new_price = COALESCE($6, new_price)
          WHERE id = 1 AND stamp = $1 AND state = ANY($2)`,
        [stamp, from, to.state, to.reason ?? null, to.newShip ?? null, to.newPrice ?? null]
      );
      if (rowCount === 1) await new EventLog(client, clock).append(event, { stamp, ...detail });
    });
  }

  private async end(row: OrderRow, reason: ShipOrderReason): Promise<void> {
    await this.move(row.stamp, ["open"], { state: "ended", reason }, "ship_purchase_ended", { yard: row.yard, shipType: row.shipType, reason });
  }

  /** Why an open order buys nothing any more, or null. */
  private lapsed(row: OrderRow): "too-old" | "interrupted" | null {
    if (this.deps.clock.now().getTime() - row.askedAt.getTime() > ORDER_TTL_MS) return "too-old";
    return this.deps.confirmed.orderAlive(row.stamp, this.deps.state.getMode()) ? null : "interrupted";
  }

  private viewOf(row: OrderRow): ShipOrderView {
    const lapsed = row.state === "open" ? this.lapsed(row) : null;
    return {
      state: lapsed === null ? row.state : "ended",
      reason: lapsed ?? row.reason,
      shipType: row.shipType,
      yard: row.yard,
      shownPrice: row.shownPrice,
      askedAt: row.askedAt.toISOString(),
      buyer: row.buyer,
      newPrice: row.newPrice,
      newShip: row.newShip,
    };
  }

  private blockOf(order: ShipOrderView | null, proposal: ProposedShip | null): ShipBlock | null {
    const status: AutopilotStatus = this.deps.state.getStatus();
    if (status !== "armed") return status;
    if (order?.state === "open") return "order-open";
    if (order?.state === "buying" || order?.state === "unclear") return "outcome-pending";
    return proposal?.buyer.state === "none" ? "no-ship" : null;
  }

  private requireArmed(): AutopilotMode {
    const status = this.deps.state.getStatus();
    const mode = this.deps.state.getMode();
    if (status !== "armed") throw new ContractDecisionError(409, status);
    if (mode === null) throw new ContractDecisionError(409, "disarmed");
    return mode;
  }

  /** The rule of the next contract's detour (`chooseDetour`), with the yard as the one target. Stored reads only. */
  private async detour(yard: string, ships: ShipSnapshot[], rowOf: ReadonlyMap<string, ShipTask>) {
    const { clients, planner, confirmed, state, clock } = this.deps;
    const system = systemOf(yard);
    const waypoints = (await clients.getStoredWaypoints(system)) ?? [];
    const live = state.getMode() === "live";
    const choice: DetourChoice | null = await chooseDetour({
      planner,
      ships,
      rowOf,
      waypoints: new Map([[system, waypoints]]),
      targets: new Set([yard]),
      moves: (row) => live || confirmed.runs(row.shipSymbol, row.cycleId),
      // A scout Live left standing goes nowhere in shadow, so it is not waited for.
      nameStanding: false,
      now: clock.now(),
    });
    return { choice, waypoints };
  }

  private async buyerOf(yard: string, fleet: ShipSnapshot[]): Promise<ShipBuyer> {
    const { tasks, planner } = this.deps;
    const ships = [...fleet].sort((a, b) => (a.symbol < b.symbol ? -1 : 1));
    const rows = new Map((await tasks.listAll()).map((r) => [r.shipSymbol, r]));
    const there = ships.find((s) => isAt(s, yard));
    if (there !== undefined) return { state: "at-yard", shipSymbol: there.symbol, scout: onlyScouts(there, rows.get(there.symbol)), flightHours: 0 };
    const { choice, waypoints } = await this.detour(yard, ships, rows);
    const ship = ships.find((s) => s.symbol === choice?.shipSymbol);
    if (choice === null || ship === undefined) return { state: "none", shipSymbol: null, scout: false, flightHours: null };
    const busy = choice.kind === "go" && choice.busy;
    // A busy scout flies from where its stop ends.
    const from = busy ? { ...ship, nav: { ...ship.nav, waypointSymbol: scoutStopOf(rows.get(ship.symbol)) ?? ship.nav.waypointSymbol } } : ship;
    const hours = await planner.flightHours(from, waypoints, yard, ships);
    return {
      state: busy ? "after-its-stop" : "goes",
      shipSymbol: ship.symbol,
      scout: onlyScouts(ship, rows.get(ship.symbol)),
      flightHours: hours === null ? null : round(hours),
    };
  }

  private proposalDeps(): ShipProposalDeps {
    const { clients, planner, tasks, contracts, clock, nextReset } = this.deps;
    return { clients, planner, tasks, contracts, clock, nextReset };
  }
}
