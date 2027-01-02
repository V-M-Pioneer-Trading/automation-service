import { Controller, Extension, Get, Path, Post, Query, Request, Response, Route, Tags, SuccessResponse } from "@tsoa/runtime";
import type { Request as ExpressRequest, Response as ExpressResponse } from "express";
import { actorOf, kindOf } from "@v-m-pioneer-trading/clerk-client";
import { SCOPE_FLEET_CONTROL } from "../auth";
import { InvalidTransitionError, type AutopilotMode, type AutopilotStatus } from "../autopilotState";
import { ContractDecisionError, type ContractDecision, type HandAcceptAnswer } from "../contractDecisions";
import { EventLog, MAX_EVENT_PAGE, type EventLogEntry } from "../eventLog";
import { CopyNotFilledError, UpstreamCallError } from "../gameClients";
import { logFailure } from "../failureDetail";
import { handControlVerdict } from "../handControl";
import { dropManualTask } from "../manualTaskDrop";
import type { NegotiateAnswer, NextContract } from "../nextContract";
import type { ShipProposalRead } from "../shipOrder";
import { PressBusy, PressRefusal } from "../press";
import { loadedRoutines, type LoadedRoutine } from "../routine";
import { confirmedCycleOf, pauseStateOf, type ConfirmedCycleState, type PauseState } from "../pauseState";
import { cannotDo, unableOf, type UnableKind } from "../shipCapability";
import type { ShipSnapshot } from "../gameClients";
import { ShipTaskRepo, type ShipTask as ShipTaskRow, type TaskKind } from "../shipTaskRepo";
import { withTransaction } from "../transaction";
import { autopilotOf, clampLimit, goneOf, HttpError, isPublicRead, readQueuesOf, type AutopilotDeps, type ErrorBody } from "./support";

export interface AutopilotSnapshot {
  status: AutopilotStatus;
  mode: AutopilotMode | null;
}

export interface EventsAnswer {
  events: EventLogEntry[];
}

// The stored task row plus what a pause makes of it (meta#197). Named `ShipTask` on purpose: the OpenAPI schema keeps
// the name consumers generate types for. Optional in the schema so generated consumer types do not break, but always
// sent; null means not applicable. (A line comment, so the schema gains no description.)
export interface ShipTaskChange extends ShipTaskRow {
  pauseState?: PauseState | null;
  confirmedCycle?: ConfirmedCycleState;
}

// What the two task reads answer (meta#355): the change shape plus the kinds the stored ship cannot do. Always sent, `[]`
// when the ship can do all, when the copy has no answer for it or when the copy could not be read.
export interface ShipTask extends ShipTaskChange {
  unable: UnableKind[];
}

export interface RoutinesAnswer {
  routines: LoadedRoutine[];
}

export interface ShipTasksAnswer {
  tasks: ShipTask[];
}

export interface ShipTaskAnswer {
  task: ShipTask;
}

// What the five write routes answer: the row as it is after the write, without `unable` (no copy read on a write).
export interface ShipTaskChangeAnswer {
  task: ShipTaskChange;
}

/** Whether an operator may act on a ship by hand now (meta#191), and the state that decided it. */
export interface HandControlAnswer {
  shipSymbol: string;
  allowed: boolean;
  /** Null when allowed; else why not, in words fit to show the operator. */
  reason: string | null;
  manual: boolean;
  status: AutopilotStatus;
  mode: AutopilotMode | null;
}

/** The Contracts read (meta#193). */
export interface ContractDecisionsAnswer {
  contracts: ContractDecision[];
  /** What the autopilot is doing about the next contract (meta#511). Optional in the schema, always sent. */
  nextContract?: NextContract;
}

const MAX_EVENTS_LIMIT = MAX_EVENT_PAGE;

/** Adds `pauseState` and `confirmedCycle` to rows the caller has already read: status and mode are read here, after them, once; nothing is written and no client called. */
function withPauseState({ state, scheduler, confirmed }: AutopilotDeps, rows: ShipTaskRow[]): ShipTaskChange[] {
  const status = state.getStatus();
  const mode = state.getMode();
  // The ship routes exist only with a scheduler; without one nothing is driven, so nothing is pausing.
  return rows.map((row) => {
    const runs = confirmed.runs(row.shipSymbol, row.cycleId);
    return {
      ...row,
      pauseState: scheduler === null ? null : pauseStateOf(row, status, mode, scheduler.lastFleet, runs),
      confirmedCycle: confirmedCycleOf(row, mode, runs),
    };
  });
}

/** How long a task read waits for the stored copy: a hung agent-service must not hold a public read for the default 15 s. A fixed bound, not a knob. */
const UNABLE_READ_TIMEOUT_MS = 2_000;

/** One ship's `unable`, or `[]` when the ship is not in the copy or its entry is malformed: the read never fails for this field. */
function unableOfCopy(ship: ShipSnapshot | null | undefined): UnableKind[] {
  if (ship === undefined || ship === null) return [];
  try {
    return unableOf(ship);
  } catch {
    return [];
  }
}

/**
 * Adds `unable` to rows already read, from the stored copy and never the game. One `GET /copy/ships` for the whole list,
 * none for an empty one; any failure of that read (not filled, 5xx, refused, timeout) leaves every `unable` empty.
 * shortcut: one copy read per list read, so agent-service's load grows with open dashboards; memoize it if that shows.
 * An outage of the copy is not logged here (copy reads are public, and the tick reports it while armed).
 */
async function withUnable(deps: AutopilotDeps, rows: ShipTaskRow[]): Promise<ShipTask[]> {
  const changes = withPauseState(deps, rows);
  if (changes.length === 0) return [];
  let copy = new Map<string, ShipSnapshot | null>();
  try {
    const ships = await deps.readShips?.(UNABLE_READ_TIMEOUT_MS);
    // The copy's body is unvalidated JSON: an entry may be null or lack a symbol.
    if (Array.isArray(ships)) copy = new Map((ships as (ShipSnapshot | null)[]).map((ship) => [ship?.symbol, ship] as const).filter((e): e is [string, ShipSnapshot | null] => typeof e[0] === "string"));
  } catch {
    // Fail open: `unable: []`.
  }
  return changes.map((change) => ({ ...change, unable: unableOfCopy(copy.get(change.shipSymbol)) }));
}

/** Runs a contracts call and answers a refusal of the domain module as the `HttpError` of the same status and message. */
async function answering<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (err instanceof ContractDecisionError) throw new HttpError(err.status, err.message);
    throw err;
  }
}

/** A SpaceTraders ship symbol as take and back accept it; anything else never reaches the table. */
const SHIP_SYMBOL_PATTERN = /^[A-Z0-9][A-Z0-9-]{0,63}$/;

/** The kinds of work a ship can be pinned to (meta#192): the planner's own, on the wire as stored. "trade" is not one: nothing assigns it. */
const PINNABLE_KINDS: readonly TaskKind[] = ["mining", "contract", "scout"];
const isPinnableKind = (kind: unknown): kind is TaskKind => PINNABLE_KINDS.some((k) => k === kind);
/** A press confirms a construction cycle too (meta#589), which no ship is pinned to. */
const isConfirmableKind = (kind: unknown): kind is TaskKind => kind === "construction" || isPinnableKind(kind);

/**
 * The autopilot lifecycle. Reads are public (routePolicy in auth.ts: the
 * dashboard stays watchable while auth-service is down); arm, pause and abort
 * need `fleet:control`. Every change goes through the lifecycle, which
 * persists it and queues it behind the restore and behind any other change.
 *
 * The reads that query the database wait their turn in a queue (meta#533, readQueue.ts); `status` answers from memory.
 *
 * Query and body are read here, not bound by tsoa: a typed binding would
 * answer its own 400 for input this service has always accepted (a repeated
 * `limit`, a non-object body).
 */
@Route("api/automation/v1/autopilot")
@Tags("autopilot")
export class AutopilotController extends Controller {
  /** Current status and mode. Waits for the restore of the persisted state, so a read never reports the "disarmed" a process starts with. */
  @Extension("x-auth", "public")
  @Get("status")
  public async status(@Request() req: ExpressRequest): Promise<AutopilotSnapshot> {
    const { lifecycle, state } = autopilotOf(req);
    // A failed restore leaves the process disarmed, and that is what it reports.
    await lifecycle.restored.catch(() => undefined);
    return { status: state.getStatus(), mode: state.getMode() };
  }

  /**
   * The routines the service has loaded (meta#628): what a ship of each kind of work does in one cycle. A task's
   * `phase` is the name of an action step of its kind's routine. A decision whose last case leads back to an earlier
   * step is a loop, and its first case names the condition that ends it. Answers from memory: no store, no game call.
   */
  @Extension("x-auth", "public")
  @Get("routines")
  public routines(): RoutinesAnswer {
    return { routines: loadedRoutines() };
  }

  /** Arms the autopilot. The body is `{ "mode": "live" | "shadow" }`, live when absent. */
  @Extension("x-auth", SCOPE_FLEET_CONTROL)
  @Post("arm")
  @Response<ErrorBody>(400, 'mode must be "live" or "shadow"')
  public async arm(@Request() req: ExpressRequest): Promise<AutopilotSnapshot> {
    const mode: unknown = (req.body as { mode?: unknown } | undefined)?.mode ?? "live";
    if (mode !== "live" && mode !== "shadow") {
      throw new HttpError(400, 'mode must be "live" or "shadow"');
    }
    return await autopilotOf(req).lifecycle.arm(mode, actorOf(req.res as ExpressResponse));
  }

  /** Pauses an armed autopilot. */
  @Extension("x-auth", SCOPE_FLEET_CONTROL)
  @Post("pause")
  @Response<ErrorBody>(409, "not armed")
  public async pause(@Request() req: ExpressRequest): Promise<AutopilotSnapshot> {
    return await this.transition(req, "pause");
  }

  /** Aborts an armed or paused autopilot. */
  @Extension("x-auth", SCOPE_FLEET_CONTROL)
  @Post("abort")
  @Response<ErrorBody>(409, "neither armed nor paused")
  public async abort(@Request() req: ExpressRequest): Promise<AutopilotSnapshot> {
    return await this.transition(req, "abort");
  }

  /** The newest events, newest first. `limit` defaults to 100 and is capped at 1000; anything unusable is the default. */
  @Extension("x-auth", "public")
  @Response<ErrorBody>(503, "too many reads are waiting: Retry-After says when to ask again")
  @Get("events")
  public async events(@Request() req: ExpressRequest, @Query() limit?: unknown): Promise<EventsAnswer> {
    return { events: await readQueuesOf(req).stored.run(goneOf(req), () => autopilotOf(req).events.list(clampLimit(limit, 100, MAX_EVENTS_LIMIT))) };
  }

  /** The task of every ship that has one, ordered by ship symbol: what the single read answers, for all ships at once. An empty list is a fleet with no tasks, not an error. Served only when the service has a fleet scheduler (mining configured). */
  @Extension("x-auth", "public")
  @Response<ErrorBody>(503, "too many reads are waiting: Retry-After says when to ask again")
  @Get("ships")
  public async ships(@Request() req: ExpressRequest): Promise<ShipTasksAnswer> {
    const deps = autopilotOf(req);
    await deps.lifecycle.restored.catch(() => undefined);
    return await readQueuesOf(req).ships.shared(goneOf(req), async () => {
      const rows = await deps.tasks.listAll();
      // One state read for the whole list, after the rows: a status change landing meanwhile is shown as what it is now.
      return { tasks: await withUnable(deps, rows) };
    });
  }

  /** The task a ship is on. Served only when the service has a fleet scheduler (mining configured). */
  @Extension("x-auth", "public")
  @Get("ships/{shipSymbol}")
  @Response<ErrorBody>(404, "no task for this ship yet")
  @Response<ErrorBody>(503, "too many reads are waiting: Retry-After says when to ask again")
  public async ship(@Request() req: ExpressRequest, @Path() shipSymbol: string): Promise<ShipTaskAnswer> {
    const deps = autopilotOf(req);
    await deps.lifecycle.restored.catch(() => undefined);
    return await readQueuesOf(req).ship.run(goneOf(req), async () => {
      const row = await deps.tasks.get(shipSymbol);
      if (row === null) {
        throw new HttpError(404, "no task for this ship yet");
      }
      // One ship: one stored-copy read of it, after the row (a 404 costs no call); failing open like the list.
      const copyShip = await deps.readShip?.(shipSymbol, UNABLE_READ_TIMEOUT_MS).catch(() => undefined);
      return { task: { ...withPauseState(deps, [row])[0], unable: unableOfCopy(copyShip) } };
    });
  }

  /**
   * Takes manual control of a ship (meta#191): the autopilot leaves it alone from its next tick. Operator only: the
   * service's own machine token also holds `fleet:control`. Any ship may be taken, row or not, because live mode locks
   * every ship to hand actions. A repeat take on a ship that is already manual and holds no task changes nothing and logs
   * nothing; on a ship with a leftover task it drops that task and logs one `manual_task_dropped` (never a second
   * `ship_manual_control_taken`). In live mode or a confirmed cycle the autopilot also takes a ship itself, after five
   * refusals (`denied`) in a row of the ship's own action: `ship_manual_control_taken` then carries
   * `actor: "system:autopilot"` and `reason: "repeated_denied"`, and only an operator hands the ship back. It also takes a
   * ship whose purchase or sale stayed unclear for 30 minutes (meta#606): `reason: "trade_unclear"`, and one that leaves a
   * construction site with material aboard (meta#589): `reason: "construction_leftover"`; and one whose needed refuel is
   * refused (meta#634): `reason: "refuel_refused"`.
   */
  @Extension("x-auth", SCOPE_FLEET_CONTROL)
  @Post("ships/{shipSymbol}/manual")
  @Response<ErrorBody>(400, "shipSymbol is not a ship symbol")
  @Response<ErrorBody>(403, "only an operator may take or return a ship")
  public async takeManualControl(@Request() req: ExpressRequest, @Path() shipSymbol: string): Promise<ShipTaskChangeAnswer> {
    return await this.changeManual(req, shipSymbol, "taken");
  }

  /** Hands a manual ship back to the autopilot; it is idle until the next assignment. Operator only, like take. A ship that is not manual is a no-op. */
  @Extension("x-auth", SCOPE_FLEET_CONTROL)
  @Post("ships/{shipSymbol}/autopilot")
  @Response<ErrorBody>(400, "shipSymbol is not a ship symbol")
  @Response<ErrorBody>(403, "only an operator may take or return a ship")
  @Response<ErrorBody>(404, "no task for this ship yet")
  public async returnToAutopilot(@Request() req: ExpressRequest, @Path() shipSymbol: string): Promise<ShipTaskChangeAnswer> {
    return await this.changeManual(req, shipSymbol, "returned");
  }

  /**
   * Pins a ship to one kind of work (meta#192). The body is `{ "kind": "mining" | "contract" | "scout" }`. From the next
   * assignment on, the planner gives the ship that kind or nothing, and never another. The pin is stored and survives a
   * restart, a replan, a pause and manual control (it applies again after back to autopilot). It preempts nothing: a task
   * under way finishes. Pinning a pinned ship replaces the pin; pinning to the same kind changes nothing and logs nothing.
   * Operator only, like take. Refused with 409 when the stored ship cannot do the kind (meta#320: a probe cannot mine, a ship
   * with no cargo hold cannot do contracts; scouting is never refused); the reason is the message. The check reads
   * agent-service's stored copy of the ship, once, before anything is written, and never calls the game. A ship the copy
   * does not hold is a 404, a copy not filled yet a 503, a copy read that failed a 502. Every pin call is checked, including
   * a repeat of the same kind.
   */
  @Extension("x-auth", SCOPE_FLEET_CONTROL)
  @Post("ships/{shipSymbol}/pin")
  @Response<ErrorBody>(400, "shipSymbol is not a ship symbol; kind must be mining, contract or scout")
  @Response<ErrorBody>(403, "only an operator may pin or release a ship")
  @Response<ErrorBody>(404, "the ship is not in the stored copy")
  @Response<ErrorBody>(409, "the ship cannot do that kind of work; the message says why")
  @Response<ErrorBody>(502, "the stored copy did not answer")
  @Response<ErrorBody>(503, "the stored copy does not exist yet")
  public async pinShip(@Request() req: ExpressRequest, @Path() shipSymbol: string): Promise<ShipTaskChangeAnswer> {
    this.requireOperator(req, shipSymbol);
    const kind: unknown = (req.body as { kind?: unknown } | undefined)?.kind;
    if (!isPinnableKind(kind)) {
      throw new HttpError(400, "kind must be mining, contract or scout");
    }
    const { readShip } = autopilotOf(req);
    // Never null here: the route is not registered without a scheduler (server.ts). Read before the transaction: no HTTP under the row lock.
    if (readShip === null) throw new HttpError(503, "the stored copy is not read by this service");
    try {
      const reason = cannotDo(await readShip(shipSymbol), kind);
      if (reason !== null) throw new HttpError(409, reason);
    } catch (err) {
      if (!(err instanceof UpstreamCallError)) throw err;
      logFailure("pin_ship_read_error", err);
      // `getShip` classifies the copy's own 503 (not filled once yet); a 404 is the copy not holding this ship.
      if (err instanceof CopyNotFilledError) throw new HttpError(503, "the stored copy does not exist yet; try again shortly");
      if (err.status === 404) throw new HttpError(404, "ship is not in the stored copy");
      throw new HttpError(502, "the stored copy did not answer");
    }
    return await this.changePin(req, shipSymbol, kind);
  }

  /** Releases a ship's pin (meta#192). Operator only. A ship with no row is a 404; one with no pin is a no-op. A task under way is untouched. */
  @Extension("x-auth", SCOPE_FLEET_CONTROL)
  @Post("ships/{shipSymbol}/unpin")
  @Response<ErrorBody>(400, "shipSymbol is not a ship symbol")
  @Response<ErrorBody>(403, "only an operator may pin or release a ship")
  @Response<ErrorBody>(404, "no task for this ship yet")
  public async unpinShip(@Request() req: ExpressRequest, @Path() shipSymbol: string): Promise<ShipTaskChangeAnswer> {
    this.requireOperator(req, shipSymbol);
    return await this.changePin(req, shipSymbol, null);
  }

  /**
   * Confirms one cycle of one ship in armed shadow (meta#484): the autopilot drives that ship until the cycle ends (a
   * mining run, one contract delivery with its fulfil on the last, or one scout read), and no other. The body is
   * `{ "kind", "target", "proposal", "stamp" }`: the work as the evaluation listed it, whether it was pressed as the
   * proposal, and the evaluation's `stamp` for the ship. On an interrupted task the same kind and target continues it;
   * another listed option ends it first. The press sends nothing itself. A repeat of the press that started the running
   * cycle answers that cycle. Operator only, like take. The 409 messages are the codes, first match wins: `disarmed`,
   * `live`, `paused`, `outdated`, `manual`, `unknown-ship`, `already-running`, `system-not-charted`, `cannot-do`,
   * `pinned`, `proposal-changed`, `not-offered`. A refused press writes nothing, except that one for an interrupted
   * contract fulfilled by hand ends that cycle.
   */
  @Extension("x-auth", SCOPE_FLEET_CONTROL)
  @Post("ships/{shipSymbol}/cycle")
  @Response<ErrorBody>(400, "shipSymbol is not a ship symbol; or the body is not kind, target, proposal and stamp")
  @Response<ErrorBody>(403, "only an operator may confirm a cycle")
  @Response<ErrorBody>(409, "disarmed, live, paused, outdated, manual, unknown-ship, already-running, system-not-charted, cannot-do, pinned, proposal-changed or not-offered")
  @Response<ErrorBody>(502, "a store the press reads did not answer")
  @Response<ErrorBody>(503, "the stored copy does not exist yet, the database is busy, or the service is shutting down")
  public async confirmCycle(@Request() req: ExpressRequest, @Path() shipSymbol: string): Promise<ShipTaskChangeAnswer> {
    const res = req.res as ExpressResponse;
    if (kindOf(res) !== "operator") throw new HttpError(403, "only an operator may confirm a cycle");
    if (!SHIP_SYMBOL_PATTERN.test(shipSymbol)) throw new HttpError(400, "shipSymbol is not a ship symbol");
    const { kind, target, proposal, stamp } = (req.body ?? {}) as { kind?: unknown; target?: unknown; proposal?: unknown; stamp?: unknown };
    if (!isConfirmableKind(kind) || typeof target !== "string" || target === "" || typeof proposal !== "boolean" || typeof stamp !== "string") {
      throw new HttpError(400, "kind, target, proposal and stamp are required");
    }
    const deps = autopilotOf(req);
    // Never absent here: the route is not registered without a scheduler (server.ts).
    if (deps.press === undefined) throw new HttpError(404, "not found");
    try {
      await deps.press(shipSymbol, { kind, target, proposal, stamp }, actorOf(res));
    } catch (err) {
      if (err instanceof PressRefusal) throw new HttpError(409, err.message);
      if (err instanceof PressBusy) throw new HttpError(503, err.message);
      if (!(err instanceof UpstreamCallError)) throw err;
      logFailure("confirm_cycle_read_error", err);
      if (err instanceof CopyNotFilledError) throw new HttpError(503, "the stored copy does not exist yet; try again shortly");
      throw new HttpError(502, "a store the press reads did not answer");
    }
    const row = await deps.tasks.get(shipSymbol);
    if (row === null) throw new Error("a confirmed ship has no row");
    return { task: withPauseState(deps, [row])[0] };
  }

  /**
   * The contracts the autopilot looked at (meta#193): every declined offer still open, with the numbers behind the
   * decision (payment, expected cost, expected profit, why it was declined, the deadline to accept), and every accepted
   * contract nobody works yet, with why it waits. Joins Postgres with agent-service's stored copy and makes no game call.
   * `nextContract` (meta#511) says what the autopilot is doing about the next contract; it makes no game call either,
   * and is `unknown` when a store it needs does not answer.
   * Public, like every read: it reads stores only and uses this service's own machine token, never the caller's header. Served only when the service has a fleet scheduler.
   */
  @Extension("x-auth", "public")
  @Get("contracts")
  @Response<ErrorBody>(404, "the service has no fleet scheduler")
  @Response<ErrorBody>(502, "a store the read needs did not answer")
  @Response<ErrorBody>(503, "the stored copy does not exist yet, or too many reads are waiting: then Retry-After says when to ask again")
  public async contractDecisions(@Request() req: ExpressRequest): Promise<ContractDecisionsAnswer> {
    this.setHeader("Cache-Control", "no-store");
    // Never null here: the route is not registered without a scheduler (server.ts).
    const decisions = autopilotOf(req).contractDecisions;
    if (decisions === null) throw new HttpError(404, "not found");
    // The next contract's queries are bounded by the same queue (meta#511).
    return await readQueuesOf(req).contracts.shared(goneOf(req), async () => ({
      contracts: await answering(() => decisions.list()),
      nextContract: await autopilotOf(req).nextContract?.read(),
    }));
  }

  /**
   * The ship the autopilot would have the operator buy (meta#518): of every type with a stored price at a yard in a system
   * the fleet is in, the one that pays its price back soonest by the work it would find free; or `reason` why there is
   * none, with `nearest`, the type that came closest. Worked out on each read from stores only, with no game call, and
   * nothing is bought; an order still unclear is settled here. A store that does not answer is the reason
   * `stores-unreadable`. `proposal.buyer` is the ship that would be at the yard and `proposal.priceLimit` the most a press
   * on this price pays. `stamp`, `pressable` and `blocked` are for the press; `order` is the last order.
   * Public, like every read: the caller's header goes nowhere, and reads wait their turn and share an answer. Served only
   * when the service has a fleet scheduler.
   */
  @Extension("x-auth", "public")
  @Get("ship-proposal")
  @Response<ErrorBody>(404, "the service has no fleet scheduler")
  @Response<ErrorBody>(503, "too many reads are waiting: Retry-After says when to ask again")
  public async shipProposal(@Request() req: ExpressRequest): Promise<ShipProposalRead> {
    this.setHeader("Cache-Control", "no-store");
    // Never null here: the route is not registered without a scheduler (server.ts).
    const { shipOrder } = autopilotOf(req);
    if (shipOrder === null) throw new HttpError(404, "not found");
    return await readQueuesOf(req).shipProposal.shared(goneOf(req), () => shipOrder.read());
  }

  /**
   * Buys the proposed ship (meta#518). The body is `{ "shipType", "yard", "price", "stamp" }`, all from the read, while
   * it is `pressable`. It writes an order and sends nothing: the next armed tick sends a ship to the yard where none is
   * there, judges reserve floor, payback and reset again on a price just read, pays at most 10 % above `price`, and
   * buys with one call that nothing repeats. Abort, restart, arming Live, a change of mode and two hours end the order.
   * A stamp works once. Operator only, in shadow and live. The 409 messages are the codes: `disarmed`, `paused`,
   * `aborted`, `already-sent` (read again; an order is open or its outcome unknown), `proposal-changed`,
   * `price-changed`, `no-ship`.
   */
  @Extension("x-auth", SCOPE_FLEET_CONTROL)
  @Post("ship-proposal/confirm")
  @SuccessResponse(202, "the order is written; nothing is sent yet")
  @Response<ErrorBody>(400, "shipType, yard, price and stamp are required")
  @Response<ErrorBody>(403, "only an operator may buy a ship")
  @Response<ErrorBody>(404, "the service has no fleet scheduler")
  @Response<ErrorBody>(409, "disarmed, paused, aborted, already-sent, proposal-changed, price-changed, no-ship or busy")
  @Response<ErrorBody>(502, "a store the press reads did not answer")
  @Response<ErrorBody>(503, "the stored copy does not exist yet, or the database is busy and nothing was written")
  public async confirmShipPurchase(@Request() req: ExpressRequest): Promise<ShipProposalRead> {
    const res = req.res as ExpressResponse;
    if (kindOf(res) !== "operator") throw new HttpError(403, "only an operator may buy a ship");
    const { shipType, yard, price, stamp } = (req.body ?? {}) as { shipType?: unknown; yard?: unknown; price?: unknown; stamp?: unknown };
    if (
      typeof shipType !== "string" ||
      shipType === "" ||
      typeof yard !== "string" ||
      yard === "" ||
      typeof price !== "number" ||
      !Number.isInteger(price) ||
      price <= 0 ||
      typeof stamp !== "string"
    ) {
      throw new HttpError(400, "shipType, yard, price and stamp are required");
    }
    this.setHeader("Cache-Control", "no-store");
    // Never null here: the route is not registered without a scheduler (server.ts).
    const { shipOrder, lifecycle } = autopilotOf(req);
    if (shipOrder === null) throw new HttpError(404, "not found");
    const read = await answering(() => shipOrder.press({ shipType, yard, price, stamp }, actorOf(res), (fn) => lifecycle.exclusive(fn)));
    this.setStatus(202);
    return read;
  }

  /**
   * Asks the game for a new contract in armed shadow (meta#511), where the autopilot only says that it would. The body
   * is `{ "shipSymbol", "stamp" }`, both from `nextContract` of the contracts read, while it is `pressable`. At most one
   * game call, and a stamp works once: a double press, a second tab or a retry sends nothing. The rule is judged again,
   * and nothing is sent unless it still says to ask with that ship. Operator only. The 409 messages are the codes:
   * `disarmed`, `paused`, `live`, `already-sent`, `changed` (read again), `refused` (the game refused).
   */
  @Extension("x-auth", SCOPE_FLEET_CONTROL)
  @Post("contracts/negotiate")
  @Response<ErrorBody>(400, "shipSymbol and stamp are required")
  @Response<ErrorBody>(403, "only an operator may ask for a contract")
  @Response<ErrorBody>(409, "disarmed, paused, live, already-sent, changed or refused")
  @Response<ErrorBody>(502, "outcome-unknown, or a store the press reads did not answer")
  @Response<ErrorBody>(503, "the stored copy does not exist yet")
  public async negotiateContractByHand(@Request() req: ExpressRequest): Promise<NegotiateAnswer> {
    const res = req.res as ExpressResponse;
    if (kindOf(res) !== "operator") throw new HttpError(403, "only an operator may ask for a contract");
    const { shipSymbol, stamp } = (req.body ?? {}) as { shipSymbol?: unknown; stamp?: unknown };
    if (typeof shipSymbol !== "string" || !SHIP_SYMBOL_PATTERN.test(shipSymbol) || typeof stamp !== "string") {
      throw new HttpError(400, "shipSymbol and stamp are required");
    }
    this.setHeader("Cache-Control", "no-store");
    // Never null here: the route is not registered without a scheduler (server.ts).
    const { nextContract } = autopilotOf(req);
    if (nextContract === null) throw new HttpError(404, "not found");
    return await answering(() => nextContract.press(shipSymbol, stamp, actorOf(res)));
  }

  /**
   * Accepts a declined contract by hand (meta#193), past `contract.minProfitThreshold` only: `credit.reserveFloor` still
   * holds when the planner assigns it, and `contract.taskWeight` 0 refuses the press. Operator only: the service's own
   * machine token holds `fleet:control` too. **At most one game call per press, and a repeat press, a retry or a
   * replica never makes another**: a contract not declined answers with its state and no call. A marker event
   * (`contract_accept_attempted`) is committed before the call, so after any attempt, crashed or not, presses answer 409
   * `outcome-pending` until a copy reconcile has settled more than 135 s after the call started. At most 2 presses run at
   * once in a process: another answers 409 `busy`, with no call. Logged as a `contract_accepted` event with `by: "operator"`. Allowed while paused, aborted or in shadow; the planner assigns
   * it on its next assignment while live. The 409 messages are the codes: `expired` (offer gone or past its deadline),
   * `not-workable`, `contracts-off`, `refused` (the game refused), `outcome-pending`, `busy`; 502 `outcome-unknown` when the
   * game did not answer.
   */
  @Extension("x-auth", SCOPE_FLEET_CONTROL)
  @Post("contracts/{contractId}/accept")
  @Response<ErrorBody>(403, "only an operator may accept a contract by hand")
  @Response<ErrorBody>(404, "no such contract, or the service has no fleet scheduler")
  @Response<ErrorBody>(409, "expired, not-workable, contracts-off, refused, outcome-pending or busy")
  @Response<ErrorBody>(502, "outcome-unknown, or a store the press reads did not answer")
  @Response<ErrorBody>(503, "the stored copy does not exist yet")
  public async acceptContractByHand(@Request() req: ExpressRequest, @Path() contractId: string): Promise<HandAcceptAnswer> {
    if (kindOf(req.res as ExpressResponse) !== "operator") {
      throw new HttpError(403, "only an operator may accept a contract by hand");
    }
    this.setHeader("Cache-Control", "no-store");
    // Never null here: the route is not registered without a scheduler (server.ts).
    const decisions = autopilotOf(req).contractDecisions;
    if (decisions === null) throw new HttpError(404, "not found");
    return await answering(() => decisions.accept(contractId, actorOf(req.res as ExpressResponse)));
  }

  /**
   * May an operator act on this ship by hand right now? fleet-service and agent-service ask before every gated hand
   * action, so the rule lives only here (`handControlVerdict`). Waits for the restore like `status`; never creates a
   * row (no row reads as not manual) and calls no upstream service. A public read of it waits its turn; a service's does not.
   */
  @Extension("x-auth", "public")
  @Response<ErrorBody>(503, "too many reads are waiting: Retry-After says when to ask again")
  @Get("ships/{shipSymbol}/hand-control")
  public async handControl(@Request() req: ExpressRequest, @Path() shipSymbol: string): Promise<HandControlAnswer> {
    const { lifecycle, state, tasks, confirmed } = autopilotOf(req);
    await lifecycle.restored.catch(() => undefined);
    const readRow = () => tasks.get(shipSymbol);
    const row = isPublicRead(req) ? await readQueuesOf(req).handControl.run(goneOf(req), readRow) : await readRow();
    const manual = row?.manual ?? false;
    // Read after the row, so a take that lands in between is seen as manual and a status change as what it is now.
    const status = state.getStatus();
    const mode = state.getMode();
    this.setHeader("Cache-Control", "no-store");
    return { shipSymbol, ...handControlVerdict(shipSymbol, status, mode, manual, confirmed.runs(shipSymbol, row?.cycleId ?? null)), manual, status, mode };
  }

  private requireOperator(req: ExpressRequest, shipSymbol: string): void {
    if (kindOf(req.res as ExpressResponse) !== "operator") {
      throw new HttpError(403, "only an operator may pin or release a ship");
    }
    if (!SHIP_SYMBOL_PATTERN.test(shipSymbol)) {
      throw new HttpError(400, "shipSymbol is not a ship symbol");
    }
  }

  /**
   * One transaction: the row is locked first (the assignment write takes the same lock, so a pin and an assignment
   * serialize), the pin and its event land together, and no event is written when nothing changed. No `settled()`:
   * nothing is dropped, so there is no tick to wait for.
   */
  private async changePin(req: ExpressRequest, shipSymbol: string, kind: TaskKind | null): Promise<ShipTaskChangeAnswer> {
    const { pool, clock } = autopilotOf(req);
    const actor = actorOf(req.res as ExpressResponse);
    const task = await withTransaction(pool, async (client) => {
      const repo = new ShipTaskRepo(client, clock);
      // Pinning creates an idle row for a ship with none, as take does; releasing does not.
      if (kind !== null) await repo.getOrCreate(shipSymbol);
      const before = await repo.getForUpdate(shipSymbol);
      if (before === null) return null;
      if (before.pinnedKind === kind) return before;
      const after = await repo.setPin(shipSymbol, kind);
      await new EventLog(client, clock).append(kind === null ? "ship_unpinned" : "ship_pinned", {
        shipSymbol,
        ...(kind === null ? {} : { kind }),
        previousKind: before.pinnedKind,
        actor,
      });
      return after;
    });
    if (task === null) {
      throw new HttpError(404, "no task for this ship yet");
    }
    return { task: withPauseState(autopilotOf(req), [task])[0] };
  }

  private async changeManual(req: ExpressRequest, shipSymbol: string, change: "taken" | "returned"): Promise<ShipTaskChangeAnswer> {
    const res = req.res as ExpressResponse;
    if (kindOf(res) !== "operator") {
      throw new HttpError(403, "only an operator may take or return a ship");
    }
    if (!SHIP_SYMBOL_PATTERN.test(shipSymbol)) {
      throw new HttpError(400, "shipSymbol is not a ship symbol");
    }
    const { pool, clock, tasks, scheduler } = autopilotOf(req);
    // Back first lets a tick in flight finish (meta#191): one that read the ship before take landed saves its result
    // unchecked, and saving it over the dropped row would put the released contract back to work and subtract its
    // delivered units twice. Once settled, the drop below sees that result. A tick starting meanwhile reads the flag
    // still set and drops the task itself, which makes the drop below a no-op.
    if (change === "returned") await scheduler?.settled();
    const result = await withTransaction(pool, async (client) => {
      const repo = new ShipTaskRepo(client, clock);
      // Back drops a task still held from a take while no live tick ran, before the flag clears, so the next tick
      // never resumes it (meta#191). A no-op when the scheduler already dropped it.
      if (change === "returned") await dropManualTask(client, clock, shipSymbol);
      const outcome = change === "taken" ? await repo.takeManualControl(shipSymbol) : await repo.returnToAutopilot(shipSymbol);
      if (outcome?.changed === true) {
        await new EventLog(client, clock).append(`ship_manual_control_${change}`, { shipSymbol, actor: actorOf(res) });
      }
      return outcome;
    });
    if (result === null) {
      throw new HttpError(404, "no task for this ship yet");
    }
    if (change === "returned") return { task: withPauseState(autopilotOf(req), [result.task])[0] };
    // Take answers only once the tick that may have read the ship before the flag landed has finished: from then on
    // nothing more is dispatched for it. That tick's own action lands, as with pause; the answer shows the row after it.
    await scheduler?.settled();
    // Nor while a press's request for a contract that may use this ship is under way (meta#511).
    await autopilotOf(req).nextContract?.settled();
    // Then the task goes, in every mode and on every take, a repeat included (meta#289): both task reads show the ship
    // idle once take has answered, not after the next live tick. It must come after settled(): that tick saves its
    // result unchecked, so a drop before it would be undone and the released contract put back to work. The drop is
    // idempotent (a second one finds the row idle), so a repeat take also heals one that crashed between the two
    // transactions. A thrown drop fails the take: the flag is saved, a retry drops. The tick's own drop stays a backstop.
    await withTransaction(pool, (client) => dropManualTask(client, clock, shipSymbol));
    const row = (await tasks.get(shipSymbol)) ?? result.task;
    return { task: withPauseState(autopilotOf(req), [row])[0] };
  }

  private async transition(req: ExpressRequest, action: "pause" | "abort"): Promise<AutopilotSnapshot> {
    try {
      const { lifecycle, scheduler } = autopilotOf(req);
      const snapshot = await lifecycle[action](actorOf(req.res as ExpressResponse));
      // Pause answers once the tick in flight has finished (meta#197): that tick read the ship before Pause and saves
      // its result only after its game call returns, so before then the row still says "waiting" for a flight or sale
      // under way. Outside the lifecycle queue, so abort is never held up by it; the status is already persisted.
      if (action === "pause") await scheduler?.settled();
      // Pause and abort both answer only after a request for a contract under way has ended (meta#511).
      await autopilotOf(req).nextContract?.settled();
      return snapshot;
    } catch (err) {
      if (err instanceof InvalidTransitionError) {
        throw new HttpError(409, err.message);
      }
      throw err;
    }
  }
}
