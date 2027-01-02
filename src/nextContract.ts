/**
 * @file Asking the game for a new contract when it holds none (meta#511).
 *
 * One rule over stored data ({@link NextContractKeeper.judge}), called by the fleet tick, the decisions read and the
 * operator's press, so they cannot disagree. **Never two requests for the one free place**: before a request the caller
 * takes the turn, one guarded write of the single `contract_request` row at the stamp it judged, which also refuses
 * to write over a request without an outcome: the row alone holds this, for two callers, two processes and a restart. **Never a request
 * while the stored contracts cannot be read or may lag.** The rule itself makes no game call.
 */

import type { Pool } from "pg";
import type { AutopilotMode, AutopilotState } from "./autopilotState";
import type { Clock } from "./clock";
import type { ConfirmedCycles } from "./confirmedCycles";
import { ACCEPT_SETTLE_MS, ContractDecisionError, isAcceptBlocked } from "./contractDecisions";
import { ContractRepo } from "./contractRepo";
import type { EventLog } from "./eventLog";
import { logFailure } from "./failureDetail";
import { CopyNotFilledError, UpstreamCallError, type Contract, type ShipSnapshot, type UnlabelledClients, type UpstreamFailureKind, type WaypointSummary } from "./gameClients";
import type { KnobRepo } from "./knobs";
import type { Planner } from "./planner";
import { isMarketplace } from "./refuelPoints";
import { cannotDo } from "./shipCapability";
import { isIdle, mayTakeContract, type ShipTask, type ShipTaskRepo } from "./shipTaskRepo";
import { negotiateLabel } from "./workLabel";

/** After a request that made no contract the game is not asked again at once (a fixed pause, no knob). */
const PAUSE_MS = 5 * 60_000;
/** The tick judges this often, and on every tick while it waits for a ship, which may be free for one tick only. */
const JUDGE_EVERY_MS = 30_000;
/** A turn older than this sends nothing: a database read after it hung, and a later judgement may free the row. */
const SEND_WITHIN_MS = 60_000;
/** How long a waypoint that refused is used last. */
const REFUSED_WAYPOINT_MS = 60 * 60_000;

/** The verdicts that prove no contract was made. None is final: every condition behind one can change. */
const PROVES_NOTHING_MADE: ReadonlySet<UpstreamFailureKind> = new Set(["rejected", "denied", "malformed", "credentials"]);

export type NextContractState = "off" | "running" | "offered" | "asking" | "waiting-for-ship" | "waiting-after-request" | "unknown";

export type NextContractReason =
  | "contracts-off"
  | "disarmed"
  | "paused"
  | "aborted"
  | "on-the-way"
  | "after-its-stop"
  | "needs-detour"
  | "no-free-ship"
  | "no-faction-waypoint"
  | "refused"
  | "outcome-unknown"
  | "offer-not-stored"
  | "stores-unreadable";

/** What the autopilot is doing about the next contract. Every member is always sent; null means not applicable. */
export interface NextContract {
  state: NextContractState;
  reason: NextContractReason | null;
  /** `running`: the contract's deadline. `offered`: the accept deadline. `waiting-after-request`: the end of the pause; null once only a reconcile is missing. */
  until: string | null;
  shipSymbol: string | null;
  waypoint: string | null;
  /** Opaque: a press sends it back, and it works once. */
  stamp: string;
  /** True only for `asking` in armed shadow: a press would send the request. */
  pressable: boolean;
}

/** What a press answers: the offer the game made. */
export interface NegotiateAnswer {
  contractId: string;
}

export interface NextContractDeps {
  pool: Pool;
  clock: Clock;
  clients: UnlabelledClients;
  knobs: KnobRepo;
  state: AutopilotState;
  tasks: ShipTaskRepo;
  events: EventLog;
  planner: Planner;
  confirmed: ConfirmedCycles;
}

/** Writes the detour of one ship as a scout task, if it may still go. */
type SendShip = (ship: ShipSnapshot, waypoint: string) => Promise<unknown>;
/** The stored waypoints of the fleet's systems, by system. */
type Waypoints = ReadonlyMap<string, WaypointSummary[]>;
type Detour = Partial<Pick<NextContract, "reason" | "shipSymbol" | "waypoint">> & { go?: Target };

/** The last request: `sent` is one in flight or one whose outcome nobody saw. */
interface RequestRow {
  stamp: number;
  asked_at: Date;
  outcome: "sent" | "offered" | "refused" | "unsent";
  contract_id: string | null;
}

interface Target {
  shipSymbol: string;
  waypoint: string;
}

/** What a judgement allows the turn to be taken with. */
interface Turn {
  stamp: number;
  freeBefore: Date | null;
}

type Outcome = { kind: "offered"; contractId: string } | { kind: "refused" | "unclear" | "unsent" | "taken" };

interface Judged {
  next: NextContract;
  /** Why the state is `unknown`. */
  error?: Error;
  /** The last request has no outcome and nothing has freed it: it may be under way, here or in another process. */
  open: boolean;
  /** The idle ship the detour sends now, when armed Live. */
  go?: Target;
  /** The turn may be taken over a `sent` row asked before this; null while no reconcile is known to vouch for one. */
  freeBefore: Date | null;
}

/** A date the game sent that cannot be read counts as ahead: it may still hold the place. */
const ahead = (date: string, now: number): boolean => !(Date.parse(date) <= now);
const readable = (date: string): string | null => (Number.isNaN(Date.parse(date)) ? null : date);

export class NextContractKeeper {
  private readonly refusedUntil = new Map<string, number>();
  private readonly inFlight = new Set<Promise<unknown>>();
  private asking: Target | null = null;
  /** The busy scout waited for (`after-its-stop`): it goes when its stop ends. In memory, so a restart chooses anew. */
  private chosen: string | null = null;
  private mode: AutopilotMode | null = null;
  private judgedAt: number | null = null;
  private waitingForShip = false;
  private shadowLogged: string | null = null;

  constructor(private readonly deps: NextContractDeps) {}

  /** The decisions read. Never throws: what cannot be read is `unknown`. */
  async read(): Promise<NextContract> {
    const { next } = await this.judge();
    // Shown only, never acted on: tick and press judge by the row, which says a request has no outcome yet.
    if (this.asking === null || next.state === "off") return next;
    return { ...next, state: "asking", reason: null, until: null, pressable: false, ...this.asking };
  }

  /** Resolves once no request is under way, from the tick or a press: what pause, abort and take answer after. */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.inFlight]);
  }

  /**
   * The armed tick's part, on the tick's own ship list. Live asks, or has `sendShip` write the detour; shadow only logs,
   * once per change. Never throws.
   */
  async tick(ships: ShipSnapshot[], mode: AutopilotMode | null, sendShip: SendShip): Promise<void> {
    const { clock, events, state } = this.deps;
    try {
      if (mode !== this.mode) {
        this.mode = mode;
        this.judgedAt = null;
        this.waitingForShip = false;
        this.shadowLogged = null;
        this.chosen = null;
      }
      const now = clock.now().getTime();
      if (!this.waitingForShip && this.judgedAt !== null && now - this.judgedAt < JUDGE_EVERY_MS) return;
      this.judgedAt = now;
      const { next, error, freeBefore, go } = await this.judge(ships);
      if (error !== undefined) logFailure("next_contract_error", error);
      // A failed judgement says nothing about the wait: the ship may be free for this one tick only.
      if (next.state !== "unknown") this.waitingForShip = next.state === "waiting-for-ship";
      const { shipSymbol, waypoint } = next;
      if (next.state !== "unknown") this.chosen = next.reason === "after-its-stop" ? shipSymbol : null;
      const asks = next.state === "asking";
      if ((!asks && next.reason !== "needs-detour") || shipSymbol === null || waypoint === null) {
        this.shadowLogged = null;
        const goes = ships.find((s) => s.symbol === go?.shipSymbol);
        if (go !== undefined && goes !== undefined) await sendShip(goes, go.waypoint);
        return;
      }
      if (mode === "live") {
        const live = (): boolean => state.getStatus() === "armed" && state.getMode() === "live";
        await this.send({ shipSymbol, waypoint }, { stamp: Number(next.stamp), freeBefore }, live, { by: "autopilot" });
        return;
      }
      const key = `${next.state}|${shipSymbol}|${waypoint}`;
      if (key === this.shadowLogged) return;
      await events.append("negotiation_shadow", { shipSymbol, waypoint });
      this.shadowLogged = key;
    } catch (err) {
      logFailure("next_contract_error", err);
    }
  }

  /**
   * The operator's press in armed shadow: at most one request, with the ship and stamp the read named. The 409 messages
   * are the codes: `disarmed`, `paused`, `live`, `already-sent` (the stamp is used), `changed`, `refused`.
   */
  async press(shipSymbol: string, stamp: string, actor: string | null): Promise<NegotiateAnswer> {
    const { state } = this.deps;
    const status = state.getStatus();
    if (status !== "armed" && status !== "paused") throw new ContractDecisionError(409, "disarmed");
    if (status === "paused") throw new ContractDecisionError(409, "paused");
    if (state.getMode() === "live") throw new ContractDecisionError(409, "live");
    const { next, error, open, freeBefore } = await this.judge();
    if (error !== undefined) {
      if (!(error instanceof UpstreamCallError)) throw error;
      logFailure("next_contract_error", error);
      if (error instanceof CopyNotFilledError) throw new ContractDecisionError(503, "the stored copy does not exist yet; try again shortly");
      throw new ContractDecisionError(502, "a store the press reads did not answer");
    }
    if (next.stamp !== stamp || open) throw new ContractDecisionError(409, "already-sent");
    if (next.state !== "asking" || next.shipSymbol !== shipSymbol || next.waypoint === null) throw new ContractDecisionError(409, "changed");
    const shadow = (): boolean => state.getStatus() === "armed" && state.getMode() === "shadow";
    const outcome = await this.send({ shipSymbol, waypoint: next.waypoint }, { stamp: Number(stamp), freeBefore }, shadow, { by: "operator", actor });
    switch (outcome.kind) {
      case "offered":
        return { contractId: outcome.contractId };
      case "refused":
        throw new ContractDecisionError(409, "refused");
      case "unclear":
        throw new ContractDecisionError(502, "outcome-unknown");
      case "taken":
        throw new ContractDecisionError(409, "already-sent");
      case "unsent":
        throw new ContractDecisionError(409, "changed");
    }
  }

  /**
   * The rule. Reads in this order and stops at the first that settles it: status, `contract.taskWeight`, the request
   * row (and, for a request that may have made a contract, the copy's last reconcile, BEFORE the list it vouches for),
   * the stored contracts, the ships, their systems' stored waypoints.
   */
  private async judge(tickShips?: ShipSnapshot[]): Promise<Judged> {
    const { pool, clock, clients, knobs, state, tasks } = this.deps;
    let stamp = "0";
    let open = false;
    let freeBefore: Date | null = null;
    const judged = (s: NextContractState, rest: Partial<NextContract> = {}): Judged => ({
      next: {
        state: s,
        reason: null,
        until: null,
        shipSymbol: null,
        waypoint: null,
        stamp,
        pressable: s === "asking" && state.getStatus() === "armed" && state.getMode() === "shadow",
        ...rest,
      },
      open,
      freeBefore,
    });
    try {
      const row = (await pool.query<RequestRow>("SELECT stamp, asked_at, outcome, contract_id FROM contract_request")).rows.at(0);
      stamp = String(row?.stamp ?? 0);
      open = row?.outcome === "sent";
      const status = state.getStatus();
      if (status !== "armed") return judged("off", { reason: status });
      if ((await knobs.getValues())["contract.taskWeight"] <= 0) return judged("off", { reason: "contracts-off" });
      const now = clock.now().getTime();
      const pauseEnd = row === undefined ? 0 : row.asked_at.getTime() + PAUSE_MS;
      // Whether a reconcile has settled late enough after the request to have seen what it made.
      let reconciled = false;
      if (row !== undefined && (row.outcome === "sent" || row.outcome === "offered") && now >= pauseEnd) {
        const { lastReconciledAt } = await clients.getCopyStatus();
        const at = Date.parse(lastReconciledAt ?? "");
        reconciled = !Number.isNaN(at) && !isAcceptBlocked(row.asked_at, lastReconciledAt);
        if (!Number.isNaN(at)) freeBefore = new Date(at - ACCEPT_SETTLE_MS);
        open &&= !reconciled;
      }

      const contracts: Contract[] = await clients.getContracts();
      const taken = await new ContractRepo(pool, clock).takenIds();
      let offer: Contract | undefined;
      for (const c of contracts) {
        if (c.fulfilled) continue;
        // Our own table alone never holds the place (it keeps rows of earlier universes); it only fills in an accept
        // the copy missed.
        if ((c.accepted || taken.has(c.id)) && ahead(c.terms.deadline, now)) return judged("running", { until: readable(c.terms.deadline) });
        if (!c.accepted && ahead(c.deadlineToAccept, now)) offer ??= c;
      }
      if (offer !== undefined) return judged("offered", { until: readable(offer.deadlineToAccept) });

      const until = now < pauseEnd ? new Date(pauseEnd).toISOString() : null;
      const waiting = (reason: NextContractReason): Judged => judged("waiting-after-request", { reason, until });
      if (row?.outcome === "refused" && until !== null) return waiting("refused");
      if (row?.outcome === "sent" && !reconciled) return waiting("outcome-unknown");
      if (row?.outcome === "offered" && !reconciled && !contracts.some((c) => c.id === row.contract_id)) return waiting("offer-not-stored");

      const ships = [...(tickShips ?? (await clients.getShips()))].sort((a, b) => (a.symbol < b.symbol ? -1 : 1));
      const rows = new Map((await tasks.listAll()).map((r) => [r.shipSymbol, r]));
      // Read without a token: navigation-service answers from its store alone, so neither the tick nor the public read
      // can make it call the game. An uncharted system (null) holds no faction waypoint we know of.
      const systems = [...new Set(ships.map((s) => s.nav.systemSymbol))];
      const lists = await Promise.all(systems.map((system) => clients.getStoredWaypoints(system)));
      const waypoints = new Map(systems.map((system, i) => [system, lists[i] ?? []]));
      const target = this.shipFor(ships, rows, waypoints);
      if (target !== null) return judged("asking", target);
      const { go, ...detour } = await this.detour(ships, rows, waypoints);
      return { ...judged("waiting-for-ship", detour), go };
    } catch (err) {
      return { ...judged("unknown", { reason: "stores-unreadable" }), error: err as Error };
    }
  }

  /**
   * A ship that is at a faction waypoint already, whatever its task: the call does not interrupt it. First a waypoint
   * that has not just refused, then the system of the ship discovery would judge the offer from (a decline there holds
   * until newer prices are read), then docked ships, then by symbol. `ships` come sorted by symbol.
   */
  private shipFor(ships: ShipSnapshot[], rowOf: ReadonlyMap<string, ShipTask>, waypoints: Waypoints): Target | null {
    const { clock } = this.deps;
    const driven = ships.filter((s) => rowOf.get(s.symbol)?.manual !== true);
    const free = driven.filter((s) => s.nav.status === "DOCKED" || s.nav.status === "IN_ORBIT");
    const taker = driven.find((s) => {
      const row = rowOf.get(s.symbol);
      return (row === undefined || mayTakeContract(row)) && cannotDo(s, "contract") === null;
    });
    const faction = new Set([...waypoints.values()].flat().filter((w) => w.faction != null).map((w) => w.symbol));
    const now = clock.now().getTime();
    const rank = (s: ShipSnapshot): number =>
      ((this.refusedUntil.get(s.nav.waypointSymbol) ?? 0) > now ? 4 : 0) +
      (s.nav.systemSymbol === taker?.nav.systemSymbol ? 0 : 2) +
      (s.nav.status === "DOCKED" ? 0 : 1);
    // Stable: ties stay in symbol order.
    const best = free.filter((s) => faction.has(s.nav.waypointSymbol)).sort((a, b) => rank(a) - rank(b)).at(0);
    return best === undefined ? null : { shipSymbol: best.symbol, waypoint: best.nav.waypointSymbol };
  }

  /**
   * Nobody is at a faction waypoint: which ship goes, as an ordinary scout task, so only waypoints with a market count.
   * A scout on its way is awaited. Else the nearest scout, a busy one after its stop; else the nearest idle ship with no
   * pin or pinned to scouting. In shadow only a scout in a running confirmed cycle moves, and `needs-detour` names the
   * ship that would have to. Writes and remembers nothing, so the public read may ask.
   */
  private async detour(ships: ShipSnapshot[], rowOf: ReadonlyMap<string, ShipTask>, waypoints: Waypoints): Promise<Detour> {
    const { clock, confirmed, planner, state } = this.deps;
    const now = clock.now();
    const factions = [...waypoints.values()].flat().filter((w) => w.faction != null);
    if (factions.length === 0 && ships.length > 0) return { reason: "no-faction-waypoint" };
    const targets = new Set(
      factions.filter((w) => isMarketplace(w) && (this.refusedUntil.get(w.symbol) ?? 0) <= now.getTime()).map((w) => w.symbol)
    );
    const live = state.getMode() === "live";
    const moves = (row: ShipTask): boolean => live || confirmed.runs(row.shipSymbol, row.cycleId);
    const driven = ships.filter((s) => rowOf.get(s.symbol)?.manual !== true);
    // Where the scout task of this ship ends, if it has one.
    const scoutStop = (s: ShipSnapshot): string | null => {
      const row = rowOf.get(s.symbol);
      return row?.taskKind === "scout" && !isIdle(row) ? row.asteroidWaypoint : null;
    };

    // A scout that moves first: in shadow one left by Live stands still and must not hide it.
    const heading = driven.flatMap((s) => {
      const row = rowOf.get(s.symbol);
      const stop = scoutStop(s);
      return row === undefined || stop === null || !targets.has(stop) ? [] : [{ shipSymbol: s.symbol, waypoint: stop, moves: moves(row) }];
    });
    const awaited = heading.find((h) => h.moves) ?? heading.at(0);
    if (awaited !== undefined) {
      const { shipSymbol, waypoint } = awaited;
      return { reason: awaited.moves ? "on-the-way" : "needs-detour", shipSymbol, waypoint };
    }

    const idle = (s: ShipSnapshot): boolean => {
      const row = rowOf.get(s.symbol);
      return row === undefined || isIdle(row);
    };
    const mayScout = driven.filter((s) => (rowOf.get(s.symbol)?.pinnedKind ?? "scout") === "scout");
    // A busy scout is judged from where its stop ends.
    const atStop = mayScout.flatMap((s) => {
      const row = rowOf.get(s.symbol);
      const stop = scoutStop(s);
      return row === undefined || stop === null || !moves(row) ? [] : [{ ...s, nav: { ...s.nav, waypointSymbol: stop } }];
    });
    const scoutOnly = (s: ShipSnapshot): boolean =>
      rowOf.get(s.symbol)?.pinnedKind === "scout" || (cannotDo(s, "mining") !== null && cannotDo(s, "contract") !== null);
    const remembered = mayScout.filter((s) => s.symbol === this.chosen && (idle(s) || atStop.some((b) => b.symbol === s.symbol)));
    const nearest = (of: ShipSnapshot[]): Promise<Target | null> => planner.nearestScout(of, waypoints, targets, ships, now);

    const target =
      (await nearest(remembered.map((s) => atStop.find((b) => b.symbol === s.symbol) ?? s))) ??
      (await nearest([...atStop, ...mayScout.filter((s) => idle(s) && scoutOnly(s))])) ??
      (await nearest(mayScout.filter(idle)));
    if (target === null) return { reason: "no-free-ship" };
    // Shadow sends nobody after a stop either.
    if (atStop.some((s) => s.symbol === target.shipSymbol)) return { reason: live ? "after-its-stop" : "needs-detour", ...target };
    return live ? { reason: "on-the-way", ...target, go: target } : { reason: "needs-detour", ...target };
  }

  private send(target: Target, turn: Turn, allowed: () => boolean, by: Record<string, unknown>): Promise<Outcome> {
    const sending = this.request(target, turn, allowed, by);
    this.inFlight.add(sending);
    const done = (): void => { this.inFlight.delete(sending); };
    void sending.then(done, done);
    return sending;
  }

  private async request(target: Target, judged: Turn, allowed: () => boolean, by: Record<string, unknown>): Promise<Outcome> {
    const { pool, clock, clients, events, knobs, tasks } = this.deps;
    const { shipSymbol, waypoint } = target;
    // The turn, committed before the call: tick, press, second tab, replica and restart share this one lock, and no
    // connection is held during the call. A failed write sends nothing. A `sent` row is written over only once the
    // pause and a reconcile have both freed it, whatever the caller judged.
    const askedAt = clock.now();
    const turn = await pool.query<{ stamp: number }>(
      `INSERT INTO contract_request (id, stamp, asked_at, outcome, ship_symbol) VALUES (1, 1, $1, 'sent', $2)
       ON CONFLICT (id) DO UPDATE SET stamp = contract_request.stamp + 1, asked_at = $1, outcome = 'sent', ship_symbol = $2, contract_id = NULL
       WHERE contract_request.stamp = $3
         AND (contract_request.outcome <> 'sent' OR (contract_request.asked_at <= $4 AND contract_request.asked_at < $5))
       RETURNING stamp`,
      [askedAt, shipSymbol, judged.stamp, new Date(askedAt.getTime() - PAUSE_MS), judged.freeBefore]
    );
    const stamp = turn.rows.at(0)?.stamp;
    if (stamp === undefined) return { kind: "taken" };
    const record = async (outcome: RequestRow["outcome"], contractId: string | null = null): Promise<void> => {
      await pool.query("UPDATE contract_request SET outcome = $2, contract_id = $3 WHERE id = 1 AND stamp = $1", [stamp, outcome, contractId]);
    };

    this.asking = target;
    try {
      // Read again right before the call. Status and mode last, with no await between them and the call, and judged
      // once: a change and its undoing while `unsent` is written must not send a request recorded as not sent.
      let go = false;
      try {
        const manual = (await tasks.get(shipSymbol))?.manual === true;
        const contractsOn = (await knobs.getValues())["contract.taskWeight"] > 0;
        go = !manual && contractsOn && clock.now().getTime() - askedAt.getTime() < SEND_WITHIN_MS && allowed();
      } finally {
        // A read that threw ends here too: nothing was sent.
        if (!go) await record("unsent");
      }
      if (!go) return { kind: "unsent" };

      // The event is written beside the call, not before it: nothing may come between the check above and the request.
      const [answer, logged] = await Promise.allSettled([
        clients.forWork(negotiateLabel(stamp)).negotiateContract(shipSymbol),
        events.append("negotiation_sent", { shipSymbol, waypoint, ...by }),
      ]);
      if (logged.status === "rejected") logFailure("next_contract_error", logged.reason);

      const contractId: unknown = answer.status === "fulfilled" ? (answer.value as { data?: { contract?: { id?: unknown } } } | undefined)?.data?.contract?.id : undefined;
      if (typeof contractId === "string") {
        await record("offered", contractId);
        await events.append("negotiation_offered", { shipSymbol, contractId });
        return { kind: "offered", contractId };
      }
      const err: unknown = answer.status === "rejected" ? answer.reason : new Error("the answer names no contract");
      const failureKind = err instanceof UpstreamCallError ? err.kind : "internal";
      const refused = err instanceof UpstreamCallError && PROVES_NOTHING_MADE.has(err.kind);
      if (refused) {
        this.refusedUntil.set(waypoint, clock.now().getTime() + REFUSED_WAYPOINT_MS);
        await record("refused");
      }
      await events.append(refused ? "negotiation_refused" : "negotiation_unclear", {
        shipSymbol,
        waypoint,
        request: logFailure("next_contract_error", err),
        failureKind,
      });
      return { kind: refused ? "refused" : "unclear" };
    } finally {
      this.asking = null;
    }
  }
}
