import type { Pool, PoolClient } from "pg";
import { AUTOPILOT_ACTOR } from "./autopilotLifecycle";
import type { AutopilotMode, AutopilotState } from "./autopilotState";
import type { Clock } from "./clock";
import {
  clearPurchaseMark,
  confirmedShips,
  endConfirmedCycle,
  markPurchaseSent,
  purchaseWasSent,
  startConfirmedCycle,
  type ConfirmedCycles,
} from "./confirmedCycles";
import { discoverAndEvaluateContracts } from "./contractDiscovery";
import { goneContract } from "./goneContract";
import { decideHandWork } from "./contractHandWork";
import type { HandWork } from "./contractHandWork";
import { ContractRepo } from "./contractRepo";
import { DispatchLock } from "./dispatchLock";
import { DwellTracker } from "./dwellTracker";
import { describeFailure, logFailure } from "./failureDetail";
import { labelOf } from "./workLabel";
import { isUnreconciled } from "./reconcileSettle";
import { notedTrades, StoodDown, type TradeOutcome } from "./tradeGate";
import { heldOf,
  answerTradeNote,
  clearTradeNote,
  isSurelyRefused,
  listTradeNotes,
  markAlerted,
  readTradeNote,
  settledByHold,
  settledByReconcile,
  TRADE_UNCLEAR_LIMIT_MS,
  type Settlement,
  type TradeNote,
} from "./tradeNote";
import type { NextContractKeeper } from "./nextContract";
import type { OrderTurn, ShipOrderKeeper } from "./shipOrder";
import { advanceConstructionTask, constructionCargoAtStake } from "./constructionTask";
import { blockMaterial, ConstructionRepo, lockNumber, recordSite } from "./construction";
import { beginConstruction, type ConstructionOrder } from "./constructionAssign";
import { siteGoesBefore, surveySite } from "./constructionSurvey";
import { constructionGuard } from "./constructionWork";
import { advanceContractTask, contractCargoAtStake, SELL_PHASES, startContractTask, type PurchaseGuard } from "./contractTask";
import { EventLog } from "./eventLog";
import type { Contract, ShipSnapshot, TradeOpportunity, UnlabelledClients, UpstreamFailureKind } from "./gameClients";
import { UNRELATED_FAILURE_KINDS, UpstreamCallError } from "./gameClients";
import { REFUEL_REFUSED, REPEATED_DENIED_EVENT } from "./fleetEvents";
import { IntervalLoop } from "./intervalLoop";
import type { KnobRepo } from "./knobs";
import { dropGoneShipTask, contractsDueSince, dropOldUniverseTasks, oldTasksDue, settleResetContracts, dropManualTask, type GoneContract } from "./manualTaskDrop";
import type { MarketIntelRepo } from "./marketIntelRepo";
import { advanceMiningTask, miningCargoAtStake, startMiningTask } from "./miningTask";
import { priorsFromKnobs, type ObservationRepo } from "./observations";
import type { Planner, PlannerWalk, TargetAssignment } from "./planner";
import { taskKindOf } from "./planner";
import { advanceSiphonTask, siphonCargoAtStake } from "./siphonTask";
import { unreadSales } from "./tradeActions";
import { advanceTradeTask, bookUnclearTrade, tradeCargoAtStake } from "./tradeTask";
import { advanceScoutTask, scoutCargoAtStake, startScoutTask } from "./scoutTask";
import { isHalfBought, type RestFigures, type SeenPrice } from "./contractFigures";
import { judgingAt, leftTheStop, restAfter } from "./contractActions";
import type { SellModel } from "./scoring";
import { cannotDo } from "./shipCapability";
import type { ShipTask, TaskKind } from "./shipTaskRepo";
import { hasPendingWait, idleTask, isIdle, mayTakeContract, ShipTaskRepo } from "./shipTaskRepo";
import { RefuelRefused, type FlightRecord, type TickObservations, type TickResult, type TooDear } from "./taskFsm";
import { withTransaction } from "./transaction";

/**
 * What the scheduler decides a failure was. `UpstreamFailureKind` plus the one
 * case that never touched an upstream: our own code threw. FSMs are DB-free,
 * so an `internal` failure is a foreign phase, a contract row that vanished,
 * or a bug — deterministic, and about this task.
 */
export type FailureVerdict = UpstreamFailureKind | "internal";

export const verdictOf = (err: unknown): FailureVerdict =>
  err instanceof UpstreamCallError ? err.kind : "internal";

/**
 * `rejected`, `malformed` and `internal` are evidence about the target, and
 * spend `mine.failureRetryLimit` directly. `unavailable`, `credentials` and
 * `denied` are evidence about the fleet's plumbing and get this multiple of it instead,
 * counted separately on `ship_task.unrelated_failure_count`.
 *
 * Not infinity, and that is the point of the number rather than a boolean. A
 * permanently broken upstream answer is real — navigation-service serves a
 * deterministic 500 for a market whose cached row it cannot parse, and this
 * service asks for a forced refresh only over a stored row without prices,
 * which an unreadable row never shows, so a scout pinned to that waypoint
 * with no failure budget would retry it forever with nothing at stake and
 * nothing to show for it.
 *
 * It is a tick count, not a duration, and the two are not the same here: a
 * timer fire during an in-flight tick is dropped, and the failure this budget
 * is for is often a *hung* upstream costing the full 15s call timeout. At the
 * default 5s tick and a retry limit of 3 that is 300 ticks — at least 25
 * minutes, nearer 75 against a hung service, and proportionally more if the
 * knob is raised (its maximum, 20, gives hours). Every one of those comfortably
 * outlasts a deploy, a restart or a credential refresh, which is all the number
 * has to do.
 */
export const UNRELATED_FAILURE_RETRY_MULTIPLIER = 100;

/**
 * How many identical `denied` failures from one source in a row trip a
 * `repeated_denied` anomaly. `denied` never clears itself (the game says the
 * agent does not own that ship), so a repeat is a stuck fleet, not a blip. A
 * hiccup (token rotation, a deploy mid-flight) can fail a couple in a row;
 * five clears that. Time to page at the defaults: a failing tick source (5s
 * interval) trips in about 25s; a failing replan source (one replan per
 * REPLAN_INTERVAL_MS, 5 min) trips on the fifth replan, about 20 minutes after
 * the first failure, plus up to one anomaly-scheduler interval. Fixed, not a
 * knob: it is a tripwire against silent looping.
 *
 * It is also the point where a live autopilot stops driving the ship (meta#137): the denied run of a ship's own
 * action (`advance`) reaching it takes the ship (`takeAfterDenied`). Denials from anywhere else (the fleet read, the
 * planner, discovery, a replan) alert only, and shadow never takes.
 */
export const REPEATED_DENIED_THRESHOLD = 5;

/** Where a failure came from: the fleet replan, or everything else a tick does. */
type FailureSource = "tick" | "replan";

interface SitePick {
  waypoint: string;
  order: ConstructionOrder;
}

export interface FleetSchedulerDeps {
  state: AutopilotState;
  tasks: ShipTaskRepo;
  events: EventLog;
  clients: UnlabelledClients;
  clock: Clock;
  planner: Planner;
  knobs: KnobRepo;
  contracts: ContractRepo;
  marketIntel: MarketIntelRepo;
  observations: ObservationRepo;
  pool: Pool;
  /** The running confirmed cycles (meta#484): the one thing that lets shadow send. */
  confirmed: ConfirmedCycles;
  /** Asks for a contract when the game holds none (meta#511). Absent in suites that drive the walk alone. */
  nextContract?: NextContractKeeper;
  /** Carries out the order of a ship (meta#518). Absent in suites that drive the walk alone. */
  shipOrder?: ShipOrderKeeper;
  intervalMs: number;
  replanIntervalMs: number;
}

/**
 * Whether contract discovery (it accepts, so it spends) may run for this idle ship (meta#198): the pin allows contracts
 * (meta#192) and the stored ship can work one (`cannotDo`, meta#320). The caller has already checked the system is
 * charted. Known limit: an offer whose market or delivery point lies outside the taker's system is declined from there.
 */
const mayDiscoverWith = (row: ShipTask, ship: ShipSnapshot): boolean => mayTakeContract(row) && cannotDo(ship, "contract") === null;

/** The fleet-level key of the tick source's denied streaks: a failure no ship can be named for (the fleet read). */
const FLEET_STREAK = "";
// The replan source's one run, in the same map as the tick source's runs; no ship symbol contains a space.
const REPLAN_STREAK = " replan";

/**
 * How long a stalled ship waits before it picks again (meta#393), fixed. A pick reads every market of the system, so one
 * per 10 minutes, the usual `ship_idle` threshold, keeps a waiting ship cheap and still reported.
 */
export const STALLED_REPICK_WAIT_MS = 10 * 60_000;

/**
 * How long an instance that takes the dispatch lock over from another waits before it dispatches (meta#424), fixed. A
 * holder that lost its connection can still have one game call on its way: its answer and the write of its result
 * come first. A minute is four of the 15 s upstream timeouts.
 * shortcut: a time, not a fence; a step that outlasts it can overlap, a fencing token on the row writes if it ever does.
 */
export const TAKEOVER_QUIET_MS = 60_000;

/** What a sell-market pick depends on: a change to any of it ends a stalled ship's wait at once. */
const stallKey = (task: ShipTask, ship: ShipSnapshot): string =>
  JSON.stringify([task.updatedAt, ship.nav.waypointSymbol, ship.nav.flightMode, ship.fuel.current, ship.cargo.inventory]);

/** `reportedNoTarget`'s spell key for an unpinned ship (meta#198 W7). */
const NO_PIN = "none";

/** How long a read of a system's trade opportunities is kept, a failed one too (meta#483). Fixed, not a knob. */
const OPPORTUNITIES_KEPT_MS = 30_000;

/**
 * What one walk of the fleet reads once (meta#198): the copy's ship list, ordered by symbol, read at the start of the
 * tick; the charted systems and the planner's shared read, each fetched on first use (`undefined` until then, `null`
 * once the planner's read failed this walk); whether this tick's one discovery pass has run.
 */
interface Walk {
  /** The tick's copy fleet. A delivery during the walk takes the delivered goods out of its ship's entry (`noteDelivered`). */
  ships: ShipSnapshot[];
  mode: AutopilotMode | null;
  charted?: Set<string>;
  planner?: PlannerWalk | null;
  discovered: boolean;
  /** The systems read so far (meta#456): the discovery taker's and the planner's. */
  systems: PlannerWalk["systems"];
  /** The failures that have their error line: a system's failed read is kept, so each ship throws the same one (meta#607). */
  recorded: WeakSet<object>;
}

/** True where this walk wrote the line for this very failure before (meta#607); notes it otherwise. */
function alreadyRecorded(err: unknown, walk: Walk): boolean {
  if (typeof err !== "object" || err === null) return false;
  const known = walk.recorded.has(err);
  walk.recorded.add(err);
  return known;
}

/**
 * Keeps the walk's fleet consistent with `ship_task.units_delivered` after a delivery (meta#198). The committed spend
 * reserves `owed - held`, with `owed` read from our DB at each decision and `held` from these snapshots: a delivery
 * saves the new `units_delivered` at once while the tick-start snapshot still shows the goods aboard, which would
 * shrink the reserve by the delivered units though a delivery moves no credits. Taking them out of the snapshot keeps
 * `owed - held` where it was. A purchase is deliberately not mirrored: the walk's balance is the tick-start one too, so
 * the bought units stay reserved against a balance that has not paid for them yet (both stale the same way).
 */
function noteDelivered(walk: Walk, before: ShipTask, after: ShipTask): void {
  const delivered = after.unitsDelivered - before.unitsDelivered;
  if (after.taskKind !== "contract" || delivered <= 0 || after.tradeSymbol === null) return;
  const good = after.tradeSymbol;
  const at = walk.ships.findIndex((s) => s.symbol === after.shipSymbol);
  if (at < 0) return;
  const ship = walk.ships[at];
  const inventory = ship.cargo.inventory
    .map((i) => (i.symbol === good ? { ...i, units: Math.max(0, i.units - delivered) } : i))
    .filter((i) => i.units > 0);
  walk.ships[at] = { ...ship, cargo: { ...ship.cargo, units: inventory.reduce((n, i) => n + i.units, 0), inventory } };
}

/** What shadow mode compares between ticks, per ship: the kind of work and its target. The score detail never counts. */
function shadowDecisionKey(assignment: TargetAssignment): string {
  switch (assignment.kind) {
    case "mine": return `mine:${assignment.asteroidWaypoint}`;
    case "contract": return `contract:${assignment.contract.contractId}`;
    case "scout": return `scout:${assignment.scoutWaypoint}`;
    case "none": return "none";
  }
}

const NO_MARKET_DELIVERS = "no market pays in time; delivering what is aboard";
const FAILING_DELIVERS = "buying keeps failing; delivering what is aboard";
/** The phases in which a contract's goods may be aboard while the ship still works at buying them. */
const LOADING_PHASES: ReadonlySet<ShipTask["phase"]> = new Set(["CONTRACT_TRAVEL_TO_MARKET", "CONTRACT_PURCHASE", ...SELL_PHASES]);

/** A contract task sent on to deliver what is aboard (meta#607): the stop at the market is over. */
const toDelivery = (task: ShipTask): ShipTask => ({
  ...task,
  phase: "CONTRACT_TRAVEL_TO_DESTINATION",
  waitingUntil: null,
  paidUnitPrice: null,
  prevUnitPrice: null,
  stopReadAt: null,
  stopReads: null,
  stopSeenAt: null,
  failureCount: 0,
  unrelatedFailureCount: 0,
});

/**
 * Drives every ship of agent-service's stored copy (meta#198) — mining, contract or scout, whichever the planner
 * assigned — on a fixed interval.
 *
 * Runs while armed (full progression) or paused (only finishes an
 * already-dispatched wait, never starts a new action — that's what makes pause
 * take effect between steps instead of aborting mid-cycle). Stops entirely on
 * abort, and picks up again on re-arm.
 *
 * Each tick reads the copy's ship list once (`getShips`, no game call) and walks the ships in symbol order. Every ship
 * gets at most one atomic action per tick: a planner assignment, one dispatched command, or one elapsed wait resolved.
 * A ship with no target gets one as its own action, so a task whose cycle just completed is re-targeted on its very
 * next tick with no separate sweep. One ship's failure is that ship's: the walk goes on.
 */
export class FleetScheduler {
  private readonly loop: IntervalLoop;
  // Fleet-wide replan (meta#13) state: lastReplanAt gates every trigger source
  // (knob change, anomaly, manual, periodic) behind one shared debounce clock,
  // so triggers inside the window coalesce into one run whatever fired them.
  private lastReplanAt: Date | null = null;
  // Anchors the periodic fallback so a fresh arm doesn't read as "infinitely
  // overdue" and fire a replan on its very first live tick.
  private startedAt: Date | null = null;
  private replanRequested = false;
  private replanReason: string | null = null;
  // Cross-process guard on fleet dispatch; the loop's own guard only covers
  // this process overlapping itself. See dispatchLock.ts.
  private readonly dispatchLock: DispatchLock;
  // So standing by logs once per spell, not once per tick. Also: this process waited on another holder of the lock.
  private standbyLogged = false;
  // Set when the lock was taken over from another holder: nothing is dispatched before it (meta#424).
  private quietUntil: Date | null = null;
  // Runs of identical `denied` failures, so a stuck ship is reported instead of looping silently. The tick source keeps
  // one run per ship (meta#198), plus FLEET_STREAK for a failure no ship can be named for; the replan source keeps one
  // run (REPLAN_STREAK). Sources are kept apart because they run at different rates: a replan fails once per replan interval with many
  // clean ticks between, and those clean ticks say nothing about the replan. Only a clean outcome of the SAME source
  // resets its run (a replan that completes; that ship's step that completes), and so does any change of lifecycle
  // (pause, abort, re-arm, mode). In memory on purpose: a restart restarts it.
  private readonly streaks = new Map<string, { key: string; count: number }>();
  // Ships whose step failed this tick (and FLEET_STREAK when the tick itself did): a failed step keeps its run.
  private readonly failedThisTick = new Set<string>();
  private replanError: unknown = null;
  private lifecycle: string | null = null;
  // The scout and contract tasks being timed (meta#132). Cleared and dropped at every interruption.
  private readonly dwell = new DwellTracker();
  // The last decision shadow mode logged per ship (meta#305, meta#198), in memory only; cleared on every arm, switch,
  // pause and stop, so the first preview after one is logged.
  private readonly lastShadowDecision = new Map<string, string>();
  // The best trade logged per ship (meta#483), cleared with the decisions; and each system's opportunities, a failed
  // read included, kept for OPPORTUNITIES_KEPT_MS.
  private readonly lastShadowTrade = new Map<string, string>();
  private readonly opportunityReads = new Map<string, { at: number; read: Promise<TradeOpportunity[] | null> }>();
  // Stale rows already reported, so the replan logs each once, not every run.
  private readonly reportedStale = new Set<string>();
  // Ships already reported as having nothing viable, ship -> what it was reported with (meta#192,
  // meta#198 W7). A ship waiting for work gets one `planner_assignment` + `planner_no_viable_target` pair per spell,
  // not two events every tick; an assignment or a changed pin ends the spell. A ship found without a way out (meta#456)
  // is reported once more, and that stays reported for the spell, so a stored read that fails now and then repeats
  // nothing. In memory on purpose, like the denied streaks: a restart reports once more.
  private readonly reportedNoTarget = new Map<string, { pin: string; noExit: boolean }>();
  // Ships whose step is stalled (meta#393: no sell market): what the last pick saw and when. An entry is also the spell:
  // its event is logged only when there is none. In memory, like the above.
  private readonly stalls = new Map<string, { key: string; triedAt: number }>();
  // Ships already reported as sitting in an uncharted system, ship -> that system (meta#198): one event per spell.
  private readonly reportedUncharted = new Map<string, string>();
  /**
   * The symbols of the last successful fleet read, so the pause-state read can tell a leftover row from a driven one
   * without a read of its own (meta#198 T2); null until a fleet read has succeeded in this process (boot, a standby
   * replica), when every non-manual row counts as driven.
   */
  private fleetRead: ReadonlySet<string> | null = null;
  get lastFleet(): ReadonlySet<string> | null {
    return this.fleetRead;
  }
  // When a tick last ran to its end holding the dispatch lock: what the heartbeat route judges (meta#48).
  private tickCompletedAt: Date | null = null;
  get lastTickCompletedAt(): Date | null {
    return this.tickCompletedAt;
  }
  // The unit of work in flight (one ship's step, a replan), which `settled()` waits for (meta#198 W3).
  private inFlight: Promise<unknown> | null = null;

  constructor(private readonly deps: FleetSchedulerDeps) {
    // One lock for the whole fleet (meta#198): one process drives every ship of the copy.
    this.dispatchLock = new DispatchLock(deps.pool, "dispatch:fleet");
    // Failures of the tick itself (the fleet read, a replan) land here rather than in a ship's step, and during an
    // outage they are most of them. They carry the same verdict so nothing filtering on `failureKind` sees a partial
    // picture — they just never touch a target's retry budget, because no target has been acted on yet.
    this.loop = new IntervalLoop(deps.intervalMs, () => this.runTick(), async (err) => {
      const source: FailureSource = err === this.replanError ? "replan" : "tick";
      if (source === "tick") this.failedThisTick.add(FLEET_STREAK);
      this.dwell.clear();
      await this.recordStepFailure(err, source, this.requestedShipOf(err));
    });
  }

  /**
   * The pair every caught failure records: one `mining_tick_error` (naming the ship when one is known, plus any of the
   * row's counters in `extra`) and its count towards the source's denied run.
   */
  private async recordStepFailure(
    err: unknown,
    source: FailureSource,
    shipSymbol: string | undefined,
    extra: Record<string, unknown> = {}
  ): Promise<number> {
    await this.deps.events.append("mining_tick_error", {
      ...(shipSymbol !== undefined ? { shipSymbol } : {}),
      request: logFailure("mining_tick_error", err),
      failureKind: verdictOf(err),
      ...extra,
    });
    return await this.noteFailure(err, source, shipSymbol);
  }

  /** The ship the failing call asked about, when it said so; a fleet-level failure names none (meta#198 W4). */
  private requestedShipOf(err: unknown): string | undefined {
    return err instanceof UpstreamCallError ? err.requestedShip : undefined;
  }

  private async runTick(): Promise<void> {
    const { state } = this.deps;
    // A change of lifecycle ends every run: a paused or aborted fleet is not
    // failing "in a row" with the armed one that follows it.
    const lifecycle = `${state.getStatus()}/${state.getMode() ?? "none"}`;
    if (lifecycle !== this.lifecycle) {
      this.lifecycle = lifecycle;
      this.lastShadowDecision.clear();
      this.lastShadowTrade.clear();
      this.clearStreaks();
      this.dwell.clear();
    }
    this.failedThisTick.clear();
    await this.tick();
    if (this.dispatchLock.held) this.tickCompletedAt = this.deps.clock.now();
    // Reached only when the tick completed (a fleet read or replan failure
    // throws past here). Shadow counts: its failures are real ones.
    if (!this.failedThisTick.has(FLEET_STREAK) && state.getStatus() === "armed") this.streaks.delete(FLEET_STREAK);
  }

  private clearStreaks(): void {
    this.streaks.clear();
  }

  /**
   * Counts a run of identical `denied` failures from one source (per ship for the tick source) and, at the threshold
   * (and at each further multiple of it, for a failure that never clears), logs `repeated_denied_tripped`. The anomaly
   * checker turns that event into an anomaly, so dedupe cooldown, delivery and the stop guards are the anomaly
   * scheduler's own. Any other failure from the source breaks the run. The tick source and the replan source count
   * separately, so one incident that fails both can page once from each: by design, they are two different broken paths.
   * Returns the run's current denied count (0 when this failure is not denied or nothing is recorded), which
   * `handleTickFailure` reads to decide on the take (meta#137).
   */
  private async noteFailure(err: unknown, source: FailureSource, shipSymbol: string | undefined): Promise<number> {
    // Nothing is recorded for a loop that was stopped or an aborted fleet.
    if (this.loop.stopped || this.deps.state.getStatus() === "aborted") return 0;
    const run = source === "replan" ? REPLAN_STREAK : (shipSymbol ?? FLEET_STREAK);
    if (verdictOf(err) !== "denied") {
      this.streaks.delete(run);
      return 0;
    }
    const key = `${shipSymbol ?? FLEET_STREAK}|${String(err)}`;
    const streak = this.streaks.get(run);
    const count = streak?.key === key ? streak.count + 1 : 1;
    this.streaks.set(run, { key, count });
    // Every multiple, not just the first: a failure that outlasts the anomaly
    // cooldown must page again, and the cooldown dedupes the ones inside it.
    if (count % REPEATED_DENIED_THRESHOLD !== 0) return count;
    await this.deps.events.append(REPEATED_DENIED_EVENT, {
      ...(shipSymbol !== undefined ? { shipSymbol } : {}),
      source,
      request: describeFailure(err), // already logged in full by the mining_tick_error before it
      consecutiveFailures: count,
    });
    return count;
  }

  start(): void {
    // A fresh arm is a fresh run: abort calls stop(), so no tick ever sees the
    // fleet as aborted, and re-arming an armed fleet changes no lifecycle.
    this.clearStreaks();
    this.lifecycle = null;
    this.lastShadowDecision.clear();
    this.lastShadowTrade.clear();
    this.dwell.clear();
    this.startedAt = this.deps.clock.now();
    this.loop.start();
  }

  /** Resolves only once any in-flight tick has finished, so an abort's response means nothing is still running. */
  async stop(): Promise<void> {
    // Drain first, then hand the lock over: releasing while a tick is still
    // dispatching would let another instance start driving the same fleet
    // alongside it, which is the thing the lock exists to prevent. The walk
    // ends at the next ship once the loop is stopped, so this waits for one unit.
    await this.loop.stop();
    await this.dispatchLock.release();
    this.standbyLogged = false;
    this.quietUntil = null;
    this.clearStreaks();
    this.lifecycle = null;
    this.lastShadowDecision.clear();
    this.lastShadowTrade.clear();
    this.dwell.clear();
  }

  /**
   * Run exactly one tick, to completion. The anomaly loop has had this since
   * its own flake was fixed properly; the fleet loop did not, which is why
   * every test of mining, contracts, scouting, replan and shadow mode was
   * still racing a real timer against a FakeClock and polling a wall clock to
   * find out what happened.
   */
  forceTick(): Promise<void> {
    return this.loop.runOnce();
  }

  /**
   * Resolves once the unit of work in flight (one ship's step, a replan) has ended, without starting one (meta#198 W3).
   * The take route awaits it after writing the flag (meta#191): the step that read the ship before the flag landed
   * finishes its one action, as with pause, and every later step re-reads the row and the lifecycle, so once take
   * answers nothing more is dispatched for that ship. Take and back both drop the task only after it (meta#289), so the
   * drop sees that step's result rather than being overwritten by it. Pause waits for it the same way.
   */
  settled(): Promise<void> {
    const inFlight = this.inFlight;
    return inFlight === null ? Promise.resolve() : inFlight.then(() => undefined, () => undefined);
  }

  /** Runs one unit of work, the thing `settled()` waits for. */
  private async unit<T>(work: () => Promise<T>): Promise<T> {
    const running = work();
    this.inFlight = running;
    try {
      return await running;
    } finally {
      if (this.inFlight === running) this.inFlight = null;
    }
  }

  /**
   * Requests a fleet replan (meta#13): a knob change, a newly-recorded anomaly,
   * or the manual /planner/replan endpoint. Acted on once
   * replan.debounceSeconds has elapsed since the last replan of any kind.
   */
  requestReplan(reason: string): void {
    this.replanRequested = true;
    this.replanReason = reason;
  }

  /**
   * True unless the operator has since aborted, or switched to shadow mode outside a confirmed cycle (meta#484) —
   * the two ways an already-in-flight live dispatch's result must be discarded
   * instead of persisted. Deliberately NOT status === "armed": pausing mid-flight
   * still lets that one in-flight result land (that's the whole point of pause
   * letting the current wait finish), so "paused" must stay a pass here too.
   */
  private keepsResult(task: ShipTask): boolean {
    const { state, confirmed } = this.deps;
    return state.getStatus() !== "aborted" && (state.getMode() === "live" || confirmed.runs(task.shipSymbol, task.cycleId));
  }

  private async stoodDown(task: ShipTask): Promise<boolean> {
    // A locking read: a take queued behind the mark write is then seen. Status last, it can change while this waits.
    const row = await this.deps.tasks.getForUpdate(task.shipSymbol);
    return row?.manual === true || this.deps.state.getStatus() === "paused" || !this.keepsResult(task);
  }

  private isArmedLive(): boolean {
    const { state } = this.deps;
    return state.getStatus() === "armed" && state.getMode() === "live";
  }

  /**
   * Whether the walk may touch the next ship (meta#198 W2): the loop still runs, the fleet is still armed or paused, and
   * still in the mode the walk began in (a live walk ends on a switch to shadow, as `keepsResult` would discard it).
   */
  private mayGoOn(walk: Walk): boolean {
    const status = this.deps.state.getStatus();
    return !this.loop.stopped && (status === "armed" || status === "paused") && this.deps.state.getMode() === walk.mode;
  }

  async tick(): Promise<void> {
    const { state, clients, events } = this.deps;
    const status = state.getStatus();
    if (status !== "armed" && status !== "paused") return;

    // Only one process may drive the fleet. Another replica holding the lock
    // means this one stands by rather than double-dispatching alongside it.
    if (!(await this.dispatchLock.acquire())) {
      this.dwell.clear();
      if (!this.standbyLogged) {
        this.standbyLogged = true;
        await events.append("dispatch_standby", { reason: "another instance holds the dispatch lock" });
      }
      return;
    }
    if (this.standbyLogged) this.quietUntil = new Date(this.deps.clock.now().getTime() + TAKEOVER_QUIET_MS);
    this.standbyLogged = false;
    if (this.quietUntil !== null && this.deps.clock.now() < this.quietUntil) return;

    // First of all (meta#634): no step of this tick works a task of a universe that is gone.
    if (!(await this.dispatchLock.confirm())) return;
    await withTransaction(this.deps.pool, async (client) => {
      await dropOldUniverseTasks(client, this.deps.clock);
      await this.deps.shipOrder?.endAtReset(client); // meta#518
    });

    await this.settleEndedContracts();

    // The fleet is the copy's ship list (meta#198 W1): one store read per tick, no game call, ordered by symbol. A ship
    // new in the copy is walked from the next tick on; each step uses this list's snapshot (no per-ship getShip).
    const ships = [...(await clients.getShips())].sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
    this.fleetRead = new Set(ships.map((ship) => ship.symbol));
    this.dwell.keepOnly(this.fleetRead);
    const walk: Walk = { ships, mode: state.getMode(), discovered: false, systems: new Map(), recorded: new WeakSet() };

    // Before the replan, so it and the walk already see a released contract. Paused too: it writes our own rows only.
    // An empty list releases nothing: nobody could take a contract, and a bad copy would release the whole fleet.
    // In shadow only a confirmed cycle's ship is released (meta#484).
    if (ships.length > 0) await this.releaseGoneShips(walk);

    // Before the replan and the walk, so the ships' places are this tick's and discovery sees a new offer at once
    // (meta#511). Its own unit, its failures its own: it never stops the walk.
    // Being given the detour is a ship's one action of this tick.
    const detoured = new Set<string>();
    if (status === "armed") {
      if (!(await this.dispatchLock.confirm())) return;
      // The ship order first: the ship it sent or that waits at the yard is not the next contract's to take.
      const waiting = await this.tickShipOrder(walk);
      if (waiting !== null) detoured.add(waiting);
      const send = async (ship: ShipSnapshot, waypoint: string): Promise<void> => {
        if (!detoured.has(ship.symbol) && (await this.sendOnDetour(ship, waypoint))) detoured.add(ship.symbol);
      };
      await this.unit(async () => this.deps.nextContract?.tick(ships, walk.mode, send));
    }

    // A replan that considered a ship already spent its one action for this
    // tick (even a "no viable target" outcome); running its step as well would
    // double-fire the planner. A ship the replan didn't touch must not be blocked, hence the set.
    let replanned = new Set<string>();
    if (status === "armed" && walk.mode === "live") {
      if (!(await this.dispatchLock.confirm())) return;
      try {
        const result = await this.unit(() => this.maybeReplan(walk, detoured));
        if (result !== null) {
          if (!this.failedThisTick.has(REPLAN_STREAK)) this.streaks.delete(REPLAN_STREAK); // a replan ran clean
          replanned = result;
        }
      } catch (err) {
        this.replanError = err; // so the loop's error handler files it under the replan source
        throw err;
      }
    }

    for (const ship of ships) {
      // A lock lost during the step before (meta#424): another instance may drive the fleet now, so nothing more here.
      if (!(await this.dispatchLock.confirm())) return;
      if (!this.mayGoOn(walk)) return; // abort, stop or a mode switch: no later ship is touched
      if (replanned.has(ship.symbol) || detoured.has(ship.symbol)) continue;
      await this.unit(() => this.stepShipIsolated(ship, walk));
    }
  }

  /** The order of a ship (meta#518), its own unit: pause, abort and shutdown wait for it. */
  private async tickShipOrder(walk: Walk): Promise<string | null> {
    const { shipOrder } = this.deps;
    const { mode } = walk;
    if (shipOrder === undefined || mode === null || !(await this.dispatchLock.confirm())) return null;
    const sent: string[] = [];
    const turn: OrderTurn = {
      mode,
      send: async (ship, waypoint, actor) => {
        const done = await this.sendOnDetour(ship, waypoint, { event: "ship_purchase_ship_sent", shadow: mode === "shadow", actor });
        if (done) sent.push(ship.symbol);
        return done;
      },
      confirmLock: () => this.dispatchLock.confirm(),
      stopped: () => this.loop.stopped,
      replan: () => {
        this.requestReplan("ship-bought");
      },
    };
    const waiting = await this.unit(() => shipOrder.tick(walk.ships, turn));
    return sent.at(0) ?? waiting;
  }

  /**
   * The contracts of the tasks a reset ended (meta#634), once agent-service has reconciled since: stored reads only, and
   * none outside that time. An unreadable copy waits for the next tick.
   */
  private async settleEndedContracts(): Promise<void> {
    const { pool, clients, clock } = this.deps;
    const seenAt = await contractsDueSince(pool);
    if (seenAt === null) return;
    let offered: Contract[];
    try {
      // The reconcile time first, then the contracts: see settledByReconcile.
      const { lastReconciledAt } = await clients.getCopyStatus();
      if (isUnreconciled(seenAt, lastReconciledAt)) return;
      offered = await clients.getContracts();
    } catch (err) {
      logFailure("universe_reset_contract_error", err);
      return;
    }
    await withTransaction(pool, (client) => settleResetContracts(client, clock, offered));
  }

  /**
   * Ends the task of every ship that is gone from the copy (meta#372), each row in its own unit and transaction. The
   * stored contracts (no game call) are read once, and only for a contract task; unreadable, that row fails like a step
   * and waits for the next tick.
   */
  private async releaseGoneShips(walk: Walk): Promise<void> {
    const { tasks, clients, clock, pool } = this.deps;
    const fleet = new Set(walk.ships.map((s) => s.symbol));
    let gone = (await tasks.listAll()).filter((task) => !fleet.has(task.shipSymbol) && !isIdle(task));
    if (walk.mode !== "live" && gone.length > 0) {
      const confirmed = new Set(await confirmedShips(pool));
      gone = gone.filter((task) => confirmed.has(task.shipSymbol));
    }
    await tasks.endGoneMemberships([...fleet]);
    await this.releaseGoneNotes(fleet);
    let offered: Promise<Contract[]> | undefined;
    for (const task of gone) {
      if (!(await this.dispatchLock.confirm())) return;
      if (!this.mayGoOn(walk)) return;
      const { shipSymbol, contractId } = task;
      await this.unit(async () => {
        try {
          let contract: GoneContract | null = null;
          if (task.taskKind === "contract" && contractId !== null) {
            offered ??= clients.getContracts();
            contract = goneContract((await offered).find((c) => c.id === contractId), clock.now());
          }
          // Read again after the await: a switch to shadow or an abort during the read writes nothing.
          if (!this.mayGoOn(walk)) return;
          await withTransaction(pool, (client) => dropGoneShipTask(client, clock, shipSymbol, contract));
        } catch (err) {
          try {
            await this.recordStepFailure(err, "tick", shipSymbol);
          } catch (logErr) {
            console.error(`automation-service: could not record the failed release of ${shipSymbol}'s task`, logErr);
          }
        }
      });
    }
  }

  /**
   * A gone ship's note (meta#606) holds money and its contract back until a reconcile has settled after the trade: by
   * then the game has carried it out or never will.
   */
  private async releaseGoneNotes(fleet: ReadonlySet<string>): Promise<void> {
    const { clients, pool } = this.deps;
    const gone = (await listTradeNotes(pool)).filter((n) => !fleet.has(n.shipSymbol));
    if (gone.length === 0) return;
    let lastReconciledAt: string | null;
    try {
      ({ lastReconciledAt } = await clients.getCopyStatus());
    } catch (err) {
      logFailure("trade_gate_error", err);
      return;
    }
    for (const { shipSymbol, note } of gone) {
      if (isUnreconciled(new Date(note.sentAt), lastReconciledAt)) continue;
      // Nobody can say whether a supply arrived (meta#589): its material is not bought until the site is read.
      if (note.action === "supply" && !note.answered) await blockMaterial(pool, note.waypoint, note.good, this.deps.clock.now());
      await clearTradeNote(pool, shipSymbol);
    }
  }

  /**
   * The gate of an open trade note (meta#606), before anything of the ship's step. The ship to go on with, or null:
   * nothing is sent for it this tick. The stored copy alone judges it (no game call), and in the normal flow the tick's
   * own snapshot shows the trade, with no extra read.
   */
  private async passTradeGate(task: ShipTask, snapshot: ShipSnapshot): Promise<ShipSnapshot | null> {
    const { pool, clients } = this.deps;
    const note = await readTradeNote(pool, task.shipSymbol);
    if (note === null) return snapshot;
    let ship = snapshot;
    let settled = settledByHold(note, ship);
    if (settled === null) {
      try {
        // The reconcile time first, then the ship: see settledByReconcile.
        const { lastReconciledAt } = await clients.getCopyStatus();
        ship = await clients.getShip(task.shipSymbol);
        settled = settledByHold(note, ship) ?? settledByReconcile(note, ship, lastReconciledAt);
      } catch (err) {
        logFailure("trade_gate_error", err);
      }
    }
    if (settled === null) {
      await this.limitTradeWait(task, note);
      return null;
    }
    await this.closeTradeNote(task.shipSymbol, note, settled, ship);
    // A trade whose answer was lost: its booking is on the row now, the next tick reads it.
    return note.answered ? ship : null;
  }

  /** Closes a settled note; one whose answer was lost is booked on the task of the same cycle. */
  private async closeTradeNote(shipSymbol: string, note: TradeNote, settled: Settlement, ship?: ShipSnapshot): Promise<void> {
    const { pool, clock } = this.deps;
    const rest = await this.restOfLostBuy(note, settled, ship);
    await withTransaction(pool, async (client) => {
      const repo = new ShipTaskRepo(client, clock);
      const row = await repo.getForUpdate(shipSymbol);
      const open = await readTradeNote(client, shipSymbol);
      if (row === null || open?.sentAt !== note.sentAt) return;
      await clearTradeNote(client, shipSymbol);
      if (open.answered) return;
      // A supply whose answer was lost (meta#589): the stored site may not show it, so that material is not bought
      // again until the site is read anew.
      if (open.action === "supply" && settled.happened) {
        await blockMaterial(client, open.waypoint, open.good, clock.now());
        if (row.cycleId === open.cycleId) await repo.save({ ...row, constructionUnits: Math.max(0, (row.constructionUnits ?? 0) - settled.units) });
      }
      if (settled.happened && row.cycleId !== null && row.cycleId === open.cycleId) {
        // meta#483: a trading task also counts what it spent and bought.
        const trade = bookUnclearTrade(row, open, settled.units);
        // meta#607: nobody knows what a lost purchase paid, so the next batch reads the price on the spot again.
        if (open.action === "buy") {
          const paid = open.price === null ? {} : { prevUnitPrice: row.paidUnitPrice ?? null, paidUnitPrice: open.price };
          await repo.save({ ...row, ...paid, ...trade, stopReadAt: null });
        } else if (open.price !== null) {
          // meta#483: a trade's next batch is not decided on a price from before this sale.
          const sale = row.taskKind === "trade" ? { prevUnitPrice: row.paidUnitPrice ?? null, paidUnitPrice: open.price, stopSeenAt: clock.now() } : {};
          await repo.save({ ...row, ...sale, ...trade, cycleRevenue: row.cycleRevenue + settled.units * open.price });
        }
      }
      // Nothing bought, or another batch to come: the next purchase may be sent.
      if (open.action === "buy" && (!settled.happened || open.more)) await clearPurchaseMark(client, shipSymbol);
      // meta#607: the contract's money is spent whatever became of the cycle. The note's price, the answer being lost.
      if (open.action === "buy" && settled.happened && open.contractId !== null && open.price !== null) {
        await new ContractRepo(client, clock).addGoodsSpent(open.contractId, settled.units * open.price, rest);
      }
      await new EventLog(client, clock).append("trade_unclear_settled", {
        shipSymbol,
        action: open.action,
        tradeSymbol: open.good,
        units: settled.units,
        happened: settled.happened,
        unitPrice: open.price,
        contractId: open.contractId,
      });
    });
  }

  /**
   * The figures of the rest after a purchase whose answer was lost (meta#607), at the note's price; the ship's snapshot
   * holds the units already. Stored reads only, and never in the way of settling the note.
   */
  private async restOfLostBuy(note: TradeNote, settled: Settlement, ship: ShipSnapshot | undefined): Promise<RestFigures | undefined> {
    const { contracts, tasks, clients } = this.deps;
    if (ship === undefined || note.answered || note.action !== "buy" || !settled.happened) return undefined;
    if (note.contractId === null || note.price === null) return undefined;
    try {
      const [contract, task] = await Promise.all([contracts.get(note.contractId), tasks.get(ship.symbol)]);
      if (contract === null || task?.contractId !== note.contractId || contract.procurementMarket === null) return undefined;
      const ctx = { task, ship, contract, clients: clients.forWork(labelOf({ ...task, cycleId: task.cycleId ?? "" })), clock: this.deps.clock };
      const fuelPrice = async (): Promise<number> => (await this.sellModel(ship)).fuelCreditsPerUnitDistance;
      return restAfter(ctx, await judgingAt({ ...ctx, fuelPrice }), contract.procurementMarket, note.price, settled.units * note.price);
    } catch (err) {
      logFailure("trade_gate_error", err);
      return undefined;
    }
  }

  /** No ship waits without end (meta#606): after `TRADE_UNCLEAR_LIMIT_MS` of an armed, driven wait, it is reported. */
  private async limitTradeWait(task: ShipTask, note: TradeNote): Promise<void> {
    const { pool, clock, state, confirmed } = this.deps;
    if (task.manual || state.getStatus() !== "armed") return;
    if (state.getMode() !== "live" && !confirmed.runs(task.shipSymbol, task.cycleId)) return;
    // Counted from the arm too: a restart or a pause is no wait the autopilot could have ended.
    const since = Math.max(
      Date.parse(note.sentAt),
      this.startedAt?.getTime() ?? 0,
      note.alertedAt === null ? 0 : Date.parse(note.alertedAt)
    );
    if (clock.now().getTime() - since < TRADE_UNCLEAR_LIMIT_MS) return;
    await withTransaction(pool, async (client) => {
      await markAlerted(client, task.shipSymbol, clock.now());
      await new EventLog(client, clock).append("trade_unclear_limit", {
        shipSymbol: task.shipSymbol,
        tradeSymbol: note.good,
        action: note.action,
        units: note.units,
        unitPrice: note.price,
        contractId: note.contractId,
      });
    });
    // The one place of "what then": without this line the ship keeps waiting, with the alert again every limit.
    await this.takeShip(task, "trade_unclear");
  }

  /** One ship's step, its failure caught for that ship (meta#198 W4): same events, that ship's symbol, the walk goes on. */
  private async stepShipIsolated(ship: ShipSnapshot, walk: Walk): Promise<void> {
    const { state } = this.deps;
    try {
      await this.stepShip(ship, walk);
    } catch (err) {
      this.failedThisTick.add(ship.symbol);
      this.dwell.drop(ship.symbol);
      if (alreadyRecorded(err, walk)) return;
      try {
        await this.recordStepFailure(err, "tick", ship.symbol);
      } catch (logErr) {
        console.error(`automation-service: could not record the failure of ${ship.symbol}'s step`, logErr);
      }
      return;
    }
    // Only that ship's clean step ends its run (meta#198 W4). Shadow counts: its failures are real ones.
    if (!this.failedThisTick.has(ship.symbol) && state.getStatus() === "armed") this.streaks.delete(ship.symbol);
  }

  /**
   * One ship's step (meta#198 W2): the lifecycle and the row are read again right here, so a pause, abort, take or pin
   * that landed during an earlier ship's step holds for this one.
   */
  private async stepShip(ship: ShipSnapshot, walk: Walk): Promise<void> {
    const { state, tasks, events } = this.deps;
    const shipSymbol = ship.symbol;
    // A manual ship (meta#191) is the operator's: read-only lookup (never
    // getOrCreate), then no planner, no shadow log, no dispatch.
    // Take already dropped the task (meta#289); in live mode a task still held, say after a take whose
    // drop failed, is dropped here as the backstop and its contract released;
    // shadow leaves the row alone, unless it holds a confirmed cycle (meta#484).
    // meta#634: a reset seen during this walk: the row is the old universe's and the next tick ends it.
    if (await oldTasksDue(this.deps.pool)) return;
    const current = await tasks.get(shipSymbol);
    // meta#606: before everything else. Manual and shadow ships are settled too; only reads and our own rows.
    const passed = current === null ? ship : await this.passTradeGate(current, ship);
    // Read after the gate, which can wait on the stored copy.
    const status = state.getStatus();
    const mode = state.getMode();
    if (current?.manual === true) {
      if (!isIdle(current) && (mode === "live" || (await confirmedShips(this.deps.pool)).includes(shipSymbol))) {
        await withTransaction(this.deps.pool, (client) => dropManualTask(client, this.deps.clock, shipSymbol));
      }
      return;
    }

    if (passed === null) return;
    ship = passed;

    // Shadow mode (meta#21): run the planner's scoring cycle and log each changed
    // decision, but never touch ship_task or dispatch a ship action. Nothing is
    // ever "assigned", so the same cycle replays every tick — a continuous
    // preview of what live mode would do. Paused shadow does nothing, same as
    // paused live starts nothing new.
    //
    // The one exception (meta#484): a ship in a confirmed cycle goes on to its task step. This is the gate every send,
    // assignment and accept lies below; the register holds nothing a press of this process did not put there.
    if (mode === "shadow" && !(current !== null && this.deps.confirmed.runs(shipSymbol, current.cycleId))) {
      if (status === "armed") await this.runShadowCycle(ship, current?.pinnedKind ?? null, walk);
      return;
    }

    let task = current ?? (await tasks.getOrCreate(shipSymbol));
    if (isIdle(task)) {
      if (status !== "armed") return; // never start a new assignment while paused
      // No planning, and so no discovery, outside a charted system (meta#198): the planner's waypoint read would walk it.
      if (!(await this.inChartedSystem(ship, await this.chartedOf(walk)))) return;
      // Once per tick for the fleet (meta#198 W5), for the first idle ship whose pin allows contracts (meta#192) and
      // that can work one. The pin is read again right before it. Known limit: a pin committing during the accept
      // itself still lets that accept finish. Usually before the walk's planner read, so that read sees what discovery
      // accepted; an earlier idle ship that cannot take a contract may have opened the walk first (then the balance
      // read predates the accept: it misses the onAccepted payment, the safe side).
      if (!walk.discovered && cannotDo(ship, "contract") === null && (await this.deps.planner.canGetAway(ship, walk.systems, this.deps.clock.now()))) {
        const fresh = await tasks.get(shipSymbol);
        if (fresh !== null && mayDiscoverWith(fresh, ship)) {
          walk.discovered = await this.discoverContracts(ship, walk);
        }
      }
      const plannerWalk = await this.plannerWalkOf(walk);
      if (plannerWalk === null) return;
      await this.assignTarget(task, ship, walk, plannerWalk);
      return;
    }
    if (status === "paused" && !hasPendingWait(task)) return; // idle between steps
    // A wait that has not elapsed needs no step (meta#312). Same operator as resolveWaitIfElapsed; the clock only moves forward.
    if (task.waitingUntil !== null && this.deps.clock.now() < task.waitingUntil) return;

    // The identity is stored before anything can be sent with it (meta#476), so a restart or an abort mid-send keeps it.
    // Outside the try around `advance`: a failed write sends nothing and counts nothing against the target. From here
    // on the step works with the task that holds it, or a save would write null back.
    if (task.cycleId === null) {
      task = { ...task, ...(await tasks.ensureCycle(shipSymbol)) };
      if (!this.mayGoOn(walk)) return;
    }

    // meta#484: a confirmed cycle buys at most once, also when the answer was lost.
    const alreadySent =
      (task.phase === "CONTRACT_PURCHASE" || task.phase === "CONSTRUCTION_BUY" || task.phase === "TRADE_BUY") &&
      this.deps.confirmed.runs(shipSymbol, task.cycleId) &&
      (await purchaseWasSent(this.deps.pool, shipSymbol, task.cycleId));

    // A Pause landing during the awaits above must not start a new step (meta#197): the status read at the top of the
    // step is stale by now. Only a recorded wait may still be resolved. An abort is not handled here: its dispatch
    // happens and the result is discarded below. The FSM's own awaits before its game call (a market read before a
    // sale) remain "the step in flight".
    if (this.deps.state.getStatus() === "paused" && !hasPendingWait(task)) return;
    // The wait holds back a sell-market pick, and the read of a docked market without prices (meta#532). An entry left
    // in any other state is from a task that is over.
    const sellLeg =
      task.phase === "SELL" ||
      task.phase === "SIPHON_SELL" ||
      // meta#483: a market that shows no prices, or a good no market buys.
      task.phase === "TRADE_SELL" ||
      ((task.phase === "TRAVEL_TO_MARKET" || task.phase === "SIPHON_TRAVEL_TO_MARKET") && task.marketWaypoint === null);
    // A contract's selling leg stalls only at its sale (meta#452): a pick without a buyer goes on or gives up.
    if (!((task.taskKind === "mining" || task.taskKind === "siphon" || task.taskKind === "trade") && sellLeg) && task.phase !== "CONTRACT_SELL") {
      this.stalls.delete(shipSymbol);
    }
    const stall = this.stalls.get(shipSymbol);
    if (stall !== undefined) {
      const now = this.deps.clock.now().getTime();
      const key = stallKey(task, ship);
      if (stall.key === key && now - stall.triedAt < STALLED_REPICK_WAIT_MS) return;
      this.stalls.set(shipSymbol, { key, triedAt: now }); // before the step, so a pick that throws waits too
    }
    // A detour to sell is no dock time of the contract (meta#452).
    if (SELL_PHASES.has(task.phase)) this.dwell.drop(shipSymbol);
    // The mark is written in Live too: a task left by Live can be continued by a press.
    const { cycleId } = task;
    let mark: "none" | "failed" | "new" | "earlier" = "none";
    const confirmedStep = this.deps.confirmed.runs(shipSymbol, cycleId);
    const beforePurchase = async (): Promise<void> => {
      mark = "failed";
      mark = (await markPurchaseSent(this.deps.pool, shipSymbol, cycleId)) ? "new" : "earlier";
    };
    const trade: TradeOutcome = { unwritten: false, answered: false };
    let result: TickResult | null;
    try {
      result = await this.advance(
        task,
        ship,
        walk.ships,
        {
          alreadySent,
          beforePurchase,
          reserveFloor: () => this.deps.knobs.get("credit.reserveFloor"),
          openBuys: () => this.deps.contracts.openPurchases(),
          committedByOthers: async () =>
            this.deps.contracts.committedSpend(
              walk.ships.filter((s) => s.symbol !== shipSymbol),
              (await this.sellModel(ship)).fuelCreditsPerUnitDistance
            ),
          fuelPrice: async () => (await this.sellModel(ship)).fuelCreditsPerUnitDistance,
          noteStopRead: (at) => tasks.noteStopRead(at),
        },
        {
          outcome: trade,
          // The writes before a send can wait on the row (meta#484): a confirmed cycle sends nothing once stopped or taken.
          stoodDown: async () => confirmedStep && (await this.stoodDown(task)),
        }
      );
    } catch (err) {
      this.dwell.drop(shipSymbol);
      // Nothing of a call for the old universe is counted or written (meta#634).
      if (await oldTasksDue(this.deps.pool)) return;
      // Like a failed `ensureCycle`: nothing was sent, so nothing counts against the target.
      // (The casts undo the compiler's narrowing: the callback assigns `mark`.)
      if ((mark as string) === "failed") throw err;
      // Only this send is known not to have bought: an earlier one's mark stays (meta#484).
      const unsent = err instanceof StoodDown || trade.unwritten;
      if ((mark as string) === "new" && !trade.answered && (unsent || isSurelyRefused(err))) {
        await clearPurchaseMark(this.deps.pool, shipSymbol);
      }
      if (err instanceof StoodDown) return;
      // The note could not be written (meta#606): nothing was sent.
      if (trade.unwritten) throw err;
      // A ship that cannot fly on (meta#634): the step is not repeated.
      if (err instanceof RefuelRefused) {
        const { flight } = err;
        // The flight on the fuel aboard failed too: counted like any failure; one the game refuses, up to the usual limit.
        const giveUp =
          flight === undefined ||
          (flight.kind === "rejected" && task.failureCount + 1 >= (await this.deps.knobs.get("mine.failureRetryLimit")));
        if (giveUp) {
          await this.strand(task, err);
          return;
        }
        // Kept so that the next attempt waits its minute.
        if (this.keepsResult(task)) await tasks.noteRefuelRefused(shipSymbol, err.since);
        await this.handleTickFailure(task, flight, ship);
        return;
      }
      // meta#483: counted like any failure, and the next read of the market waits.
      if (unreadSales.has(err as object)) this.stalls.set(shipSymbol, { key: stallKey(task, ship), triedAt: this.deps.clock.now().getTime() });
      // A refusal the stored copy explains (meta#304) is applied, not counted.
      if (await this.reconcileHandWork(task, ship, err)) return;
      await this.handleTickFailure(task, err, ship);
      return;
    }
    if (result === null) return; // still waiting
    // A reset seen while the call was under way (meta#634): its answer is about the old universe.
    if (await oldTasksDue(this.deps.pool)) {
      this.dwell.drop(shipSymbol);
      await events.append("universe_reset_result_discarded", { shipSymbol, event: result.event });
      return;
    }

    // An answered batch with more to follow (meta#472): the next one may be sent. Whether or not the result is kept.
    if (result.moreToBuy === true) await clearPurchaseMark(this.deps.pool, shipSymbol);

    // Before the discard check below and the task save: the ship has flown either way (meta#392).
    await this.recordFlight(result.flight);

    // The dispatch already happened — it can't be un-sent — but an abort, or a
    // re-arm into shadow mode, during those awaits must still stop it from
    // taking further effect: no persisted phase transition, no event claiming
    // the (now shadow, or now stopped) autopilot did this.
    if (!this.keepsResult(task)) {
      await events.append("mining_discarded_after_abort", { shipSymbol, event: result.event });
      return;
    }

    // The contract FSM found the work done by hand before it bought (meta#353): apply that, keep the task, save and log
    // nothing of the step. An outcome that cannot be applied (the row moved on) is a counted failure, never a silent loop.
    if (result.handWork !== undefined) {
      this.dwell.drop(shipSymbol);
      if (!(await this.applyHandWork(task, result.handWork))) {
        await this.handleTickFailure(
          task,
          new Error(`hand work could not be applied: ${result.handWork.kind}, contract row not assigned or not lowerable`)
        );
      }
      return;
    }

    if (result.tooDear !== undefined) {
      this.dwell.drop(shipSymbol);
      await this.leaveDearMarket(result.task, ship, result.tooDear);
      return;
    }

    if (result.giveBack === true) {
      this.dwell.drop(shipSymbol);
      await this.giveContractBack(task, ship, result);
      return;
    }

    // Nothing was done and nothing is saved: the row stays as old as it is, and no failure count is reset (meta#393).
    if (result.stalled === true) {
      if (!this.stalls.has(shipSymbol)) await events.append(result.event, result.detail);
      this.stalls.set(shipSymbol, { key: stallKey(task, ship), triedAt: this.deps.clock.now().getTime() });
      return;
    }
    this.stalls.delete(shipSymbol);

    // Any successful action clears both consecutive-failure counts, unless it is no progress (meta#634).
    const saved = result.keepsFailures === true ? result.task : { ...result.task, failureCount: 0, unrelatedFailureCount: 0 };
    // No identity any more: the cycle is over (a finished cycle, a delivered or skipped trip).
    if (saved.cycleId === null) await this.saveCycleEnd(saved, result.event === "contract_fulfilled" ? task.contractId : null, trade.answered, result);
    else if (!trade.answered) await tasks.save(saved);
    else {
      // With the task or not at all (meta#606): an unanswered note is booked by the gate.
      await withTransaction(this.deps.pool, async (client) => {
        await new ShipTaskRepo(client, this.deps.clock).save(saved);
        await answerTradeNote(client, shipSymbol);
        await this.recordSupplied(client, result.supplied);
        // With the answer (meta#607): a note left unanswered is booked by the gate instead, once.
        if (result.spent !== undefined && task.contractId !== null) {
          await new ContractRepo(client, this.deps.clock).addGoodsSpent(task.contractId, result.spent, result.rest);
        }
      });
    }
    noteDelivered(walk, task, result.task);
    // meta#483: a trade's reservation falls with the purchase, so the walk's balance must too.
    if (result.paid !== undefined && walk.planner != null) {
      walk.planner = { ...walk.planner, shared: { ...walk.planner.shared, credits: walk.planner.shared.credits - result.paid } };
    }
    // Observations and the event land after the task write, so anything
    // reading them can trust the state they describe is already visible.
    await this.recordObservations(result.observations, shipSymbol);
    if (!isIdle(task) && isIdle(result.task)) await this.recordDwell(task);
    // A hand-over wrote its event already, in its own transaction.
    if (result.handOver === undefined) await events.append(result.event, result.detail);
    const { also } = result;
    if (also !== undefined && !(also.withSave === true && saved.cycleId === null)) await events.append(also.event, also.detail);
    // Last, after the save and the event (meta#492), with the task as it was before the step.
    if (result.finished === true) await this.reportFinished(task);
  }

  /** Tells agent-service a cycle is finished: one try. A lost report only undercounts, so a failure is one log line. */
  private async reportFinished(task: ShipTask): Promise<void> {
    const { cycleId, cycleBeganAt } = task;
    // A cycle that was running when the start came to be stored has none, and is not reported.
    if (cycleId === null || cycleBeganAt === null) return;
    try {
      await this.deps.clients.forWork(labelOf({ ...task, cycleId })).finishCycle(cycleBeganAt);
    } catch (err) {
      logFailure("cycle_report_error", err);
    }
  }

  /**
   * A supply's answer (meta#589), in the transaction that saves the task: its units are never counted neither as a
   * ship's nor as the site's.
   */
  private async recordSupplied(client: PoolClient, supplied: TickResult["supplied"]): Promise<void> {
    if (supplied === undefined) return;
    const { waypoint, materials } = supplied;
    await recordSite(client, waypoint, { materials, readAt: this.deps.clock.now().toISOString() });
  }

  /**
   * The step's save when the work it did is over. A cycle that is still confirmed ends here (meta#484): the contract
   * goes back owing what was not delivered (a fulfilled one is no longer `assigned`) and the ship is free. Not
   * confirmed any more (Live took the task over meanwhile), it is the plain save.
   */
  private async saveCycleEnd(task: ShipTask, fulfilled: string | null, traded: boolean, { supplied, handOver, event, detail, also }: TickResult): Promise<void> {
    const { pool, clock } = this.deps;
    await withTransaction(pool, async (client) => {
      const repo = new ShipTaskRepo(client, clock);
      await repo.getForUpdate(task.shipSymbol);
      if (traded) await answerTradeNote(client, task.shipSymbol);
      if (also?.withSave === true) await new EventLog(client, clock).append(also.event, also.detail);
      // With the end of the task or not at all (meta#484): a fulfilled row under a task that still fulfils never ends.
      if (fulfilled !== null) await new ContractRepo(client, clock).setStatus(fulfilled, "fulfilled");
      const confirmed = (await confirmedShips(client)).includes(task.shipSymbol);
      // With the end of the task or not at all (meta#589): no other work may see the goods first.
      if (handOver !== undefined) {
        const log = new EventLog(client, clock);
        if ((await repo.takeManualControl(task.shipSymbol)).changed) {
          await log.append("ship_manual_control_taken", { shipSymbol: task.shipSymbol, actor: AUTOPILOT_ACTOR, reason: handOver });
        }
        // The step's event raises the operator's alert, so it is written with the hand-over or not at all.
        await log.append(event, detail);
      }
      // After the save (meta#589): a supply that finishes the site drops every idle member, this ship among them.
      if (!confirmed) {
        await repo.save(task);
        return this.recordSupplied(client, supplied);
      }
      // A partly delivered contract is still on the row; a finished cycle's row is idle already.
      if (task.taskKind === "contract" && task.contractId !== null) {
        await new ContractRepo(client, clock).release(task.contractId, task.unitsDelivered);
      }
      // A cycle's end keeps a member of its site (meta#589).
      const site = task.constructionSite;
      await repo.save({ ...idleTask(task), ...(site == null ? {} : { constructionSite: site }) });
      await this.recordSupplied(client, supplied);
      await endConfirmedCycle(client, clock, task.shipSymbol, handOver === undefined ? "completed" : "taken");
    });
  }

  /**
   * The price on the spot makes the contract a loss (meta#607): nothing was bought. The price is kept on the contract,
   * and the ship goes to the market that still makes the whole contract worth finishing, judged on stored rows with no
   * game call. None: the contract is put off. It stays accepted, the ship is free, and the planner takes it up again
   * once a newer price makes it worth it in time. Each visit leaves a price that rules its market out, so no circle.
   */
  private async leaveDearMarket(task: ShipTask, ship: ShipSnapshot, dear: TooDear): Promise<void> {
    const { pool, clock, clients, planner, contracts } = this.deps;
    const { shipSymbol, contractId } = task;
    const row = contractId === null ? null : await contracts.get(contractId);
    if (contractId === null || row === null) throw new Error(`contract ${String(contractId)} not found for ship ${shipSymbol}`);
    // First, so that the stop's one live read is not made again while what follows cannot be read: the next tick judges
    // by the stored row of that read, or waits for it.
    await this.deps.tasks.save({ ...task, failureCount: 0 });
    // Not before the reading it came from, or that very row would count as a newer one.
    const readAt = Date.parse(dear.readAt ?? "");
    const at = new Date(Math.max(clock.now().getTime(), Number.isNaN(readAt) ? 0 : readAt)).toISOString();
    const seen: SeenPrice = dear.price === null ? { notSold: true, at } : { price: dear.price, at };
    const [context, offered] = await Promise.all([planner.loadContext(ship.nav.systemSymbol, []), clients.getContracts()]);
    const next = planner.takenUp(
      {
        ...row,
        seenPrices: { ...row.seenPrices, [dear.market]: seen },
        deadline: offered.find((c) => c.id === contractId)?.terms.deadline,
      },
      ship,
      clock.now(),
      context,
      task.unitsDelivered
    );
    const units = ship.cargo.inventory.find((i) => i.symbol === row.tradeSymbol)?.units ?? 0;
    const unitsLeft = row.unitsRequired - task.unitsDelivered - units;
    const detail = { shipSymbol, contractId, tradeSymbol: row.tradeSymbol, market: dear.market, price: dear.price, loss: dear.loss === null ? null : Math.ceil(dear.loss) };
    await withTransaction(pool, async (client) => {
      const repo = new ContractRepo(client, clock);
      const tasks = new ShipTaskRepo(client, clock);
      await repo.recordSeenPrice(contractId, dear.market, seen);
      if (next !== null) {
        // The row keeps every unit it owes the task; only the figures change, over those units.
        await repo.changeMarket(contractId, next);
        await tasks.save({
          ...task,
          phase: "CONTRACT_TRAVEL_TO_MARKET",
          waitingUntil: null,
          paidUnitPrice: null,
          prevUnitPrice: null,
          stopReadAt: null,
          stopReads: null,
          stopSeenAt: null,
          failureCount: 0,
          unrelatedFailureCount: 0,
        });
        await new EventLog(client, clock).append("contract_market_changed", { ...detail, nextMarket: next.procurementMarket });
        return;
      }
      // Goods bought for it are delivered before it is put off (meta#607), so no unit is bought a second time: the ship
      // could reach the delivery point in time, or the purchase step would have given the contract back.
      if (units > 0) {
        await tasks.save(toDelivery(task));
        await new EventLog(client, clock).append("contract_purchase_skipped", { shipSymbol, contractId, reason: NO_MARKET_DELIVERS });
        return;
      }
      // The row's figures are those of the loss that puts it off.
      if (isHalfBought(row) && dear.loss !== null) {
        await repo.setRest(contractId, { expectedProfit: -dear.loss, restUnits: Math.max(0, unitsLeft), travelDistance: row.travelDistance });
      }
      await repo.release(contractId, task.unitsDelivered);
      const newly = await repo.putOff(contractId, dear.loss ?? 0);
      await tasks.save(idleTask(task));
      await endConfirmedCycle(client, clock, shipSymbol, "failed");
      if (newly) await new EventLog(client, clock).append("contract_put_off", { ...detail, unitsAboard: units });
    });
  }

  /**
   * The ship cannot fly to its contract's delivery point (meta#490): nothing was bought, so the contract goes back and
   * the ship is free at once, with no retry to spend on an answer that stored data already gave. The planner holds it
   * from this ship for a while, as after an abandon (meta#457), and a confirmed cycle ends as `out-of-range`. A hold no
   * market takes and a passed deadline (meta#452) come back the same way and end as `failed`; the first bars the ship
   * while it is full of those goods, not the contract.
   */
  private async giveContractBack(task: ShipTask, ship: ShipSnapshot, result: TickResult): Promise<void> {
    const { pool, clock, events, planner } = this.deps;
    const { shipSymbol, contractId } = task;
    await withTransaction(pool, async (client) => {
      if (contractId !== null) await new ContractRepo(client, clock).release(contractId, task.unitsDelivered);
      await new ShipTaskRepo(client, clock).save(idleTask(task));
      await endConfirmedCycle(client, clock, shipSymbol, result.unsellable === true || result.expired === true || result.unaffordable === true ? "failed" : "out-of-range");
    });
    // An unsellable hold (meta#452) bars the ship while it is full, not the contract for a while.
    if (result.unsellable === true) planner.holdUnsellable(ship, clock.now());
    else if (contractId !== null) planner.holdRefused(shipSymbol, contractId, clock.now());
    await events.append(result.event, result.detail);
  }

  /**
   * Whether abandoning this target would strand cargo, asked of the task kind
   * rather than worked out here.
   *
   * The three kinds mean different things by the same columns — `tradeSymbol`
   * is the extracted good for mining and the deliverable for a contract, set at
   * different moments — so this used to be a conditional in the scheduler
   * enumerating contract phase names, which is the scheduler reading FSM
   * internals to make a decision the FSMs own. Same shape as `advance` below:
   * one switch, three modules, and adding a kind fails to compile until it
   * answers (meta#75 B7).
   */
  private cargoAtStake(task: ShipTask): boolean {
    switch (task.taskKind) {
      case "mining":
        return miningCargoAtStake(task);
      case "siphon":
        return siphonCargoAtStake(task);
      case "contract":
        return contractCargoAtStake(task);
      case "scout":
        return scoutCargoAtStake(task);
      case "construction":
        return constructionCargoAtStake(task);
      case "trade":
        return tradeCargoAtStake(task);
    }
  }

  /** One FSM step for whatever kind of task the ship is running. */
  private async advance(
    task: ShipTask,
    ship: ShipSnapshot,
    fleet: readonly ShipSnapshot[],
    purchase: PurchaseGuard,
    trade: { outcome: TradeOutcome; stoodDown: () => Promise<boolean> }
  ): Promise<TickResult | null> {
    const { clients, clock, contracts, pool } = this.deps;
    const { cycleId } = task;
    if (cycleId === null) throw new Error(`task of ${task.shipSymbol} has no cycle identity`);
    // Every purchase and sale of a step goes through its note (meta#606).
    const labelled = notedTrades(clients.forWork(labelOf({ ...task, cycleId })), { pool, clock, task, ship, stoodDown: trade.stoodDown }, trade.outcome);
    const ctx = { task, ship, clients: labelled, clock };
    switch (task.taskKind) {
      case "mining":
        return advanceMiningTask({ ...ctx, sellModel: (s) => this.sellModel(s) });
      case "siphon":
        return advanceSiphonTask({ ...ctx, sellModel: (s) => this.sellModel(s) });
      case "scout":
        return advanceScoutTask(ctx);
      case "trade":
        return advanceTradeTask({ ...ctx, ...purchase });
      case "construction": {
        const construction = constructionGuard({ pool, clock, clients: labelled, contracts, task, ship, fleet, fuelPrice: purchase.fuelPrice });
        return advanceConstructionTask({ ...ctx, ...purchase, construction });
      }
      case "contract": {
        const contract = task.contractId === null ? null : await contracts.get(task.contractId);
        if (contract === null) throw new Error(`contract ${String(task.contractId)} not found for ship ${task.shipSymbol}`);
        return advanceContractTask({ ...ctx, ...purchase, contract, sellModel: (s) => this.sellModel(s) });
      }
    }
  }

  /** The sell ranking's figures (meta#393): calibrated speed and fuel price, the dock time knob, the ship's fuel rate. */
  private async sellModel(ship: ShipSnapshot): Promise<SellModel> {
    const { knobs, observations } = this.deps;
    const priors = priorsFromKnobs(await knobs.getValues());
    const [model, fuel] = await Promise.all([
      observations.calibrate(priors),
      observations.fuelPerDistance(ship.symbol, ship.nav.flightMode),
    ]);
    return {
      speedUnitsPerHour: model.speedUnitsPerHour,
      fuelCreditsPerUnitDistance: model.fuelCreditsPerUnitDistance,
      overheadHours: priors.transactOverheadHoursPrior,
      fuelPerDistance: fuel.rate,
      fuelRateSource: fuel.source,
      flightMode: ship.nav.flightMode,
    };
  }

  /**
   * Persists whatever this tick taught the fleet. Deliberately best-effort: a
   * failure here costs one data point for future calibration, and must never
   * turn a successful ship action into a failed tick.
   */
  private async recordObservations(observations: TickObservations | undefined, shipSymbol: string): Promise<void> {
    if (observations === undefined) return;
    const { observations: repo, marketIntel, events } = this.deps;
    // In memory, and before the writes: a failing database must not lose the hold.
    if (observations.marketsUnpriced !== undefined) marketIntel.noteUnpriced(observations.marketsUnpriced);
    try {
      if (observations.travel !== undefined) await repo.recordTravel(observations.travel);
      if (observations.refuel !== undefined) await repo.recordTravel(observations.refuel);
      if (observations.miningCycle !== undefined) await repo.recordMiningCycle({ shipSymbol, ...observations.miningCycle });
      if (observations.marketsRefreshed !== undefined) await marketIntel.record(observations.marketsRefreshed);
    } catch (err) {
      await events.append("observation_write_error", { request: logFailure("observation_write_error", err) });
    }
  }

  /** Best-effort like `recordObservations`, and it never throws: nothing about a flight may depend on this row. */
  private async recordFlight(flight: FlightRecord | undefined): Promise<void> {
    if (flight === undefined) return;
    await this.bestEffortWrite(() => this.deps.observations.recordFlight(flight));
  }

  /**
   * The dock time of a scout or contract task that just finished (meta#132). `task` is the row before the finishing
   * step: going idle resets its kind and travelled distance. Only a timed task, never a mining one, has a start.
   */
  private async recordDwell(task: ShipTask): Promise<void> {
    const startedAt = this.dwell.close(task.shipSymbol);
    if (startedAt === undefined) return;
    const { observations, clock } = this.deps;
    await this.bestEffortWrite(() =>
      observations.recordDwell({
        shipSymbol: task.shipSymbol,
        taskKind: task.taskKind,
        taskHours: (clock.now().getTime() - startedAt.getTime()) / 3_600_000,
        travelDistance: task.cycleTravelDistance,
      })
    );
  }

  private async bestEffortWrite(write: () => Promise<void>): Promise<void> {
    const { events } = this.deps;
    try {
      await write();
    } catch (err) {
      try {
        await events.append("observation_write_error", { request: logFailure("observation_write_error", err) });
      } catch (appendErr) {
        logFailure("observation_write_error", appendErr);
      }
    }
  }

  /**
   * Gates every replan trigger behind one shared debounce/interval clock. A
   * requested replan runs once replan.debounceSeconds has elapsed since the
   * last replan of any kind; the periodic fallback runs on replanIntervalMs
   * regardless, so a replan still happens even if nobody asks for one.
   */
  private async maybeReplan(walk: Walk, held: ReadonlySet<string>): Promise<Set<string> | null> {
    const { clock, knobs, replanIntervalMs } = this.deps;
    const now = clock.now();
    const debounceMs = (await knobs.get("replan.debounceSeconds")) * 1000;

    // Infinity until the very first replan ever runs, so an early request
    // isn't held back waiting on a run that hasn't happened yet.
    const sinceLastReplan = this.lastReplanAt === null ? Infinity : now.getTime() - this.lastReplanAt.getTime();
    const requestReady = this.replanRequested && sinceLastReplan >= debounceMs;

    // Due replanIntervalMs after the last replan of any kind, or after arm if
    // none has run yet — never immediately at arm time.
    const baseline = this.lastReplanAt ?? this.startedAt;
    const sinceBaseline = baseline === null ? Infinity : now.getTime() - baseline.getTime();
    const intervalReady = sinceBaseline >= replanIntervalMs;

    if (!requestReady && !intervalReady) return null;

    const reason = requestReady ? (this.replanReason ?? "requested") : "interval";
    this.replanRequested = false;
    this.replanReason = null;
    this.lastReplanAt = now;

    // Re-scores every ship of the tick's fleet with no assigned target, in symbol order (`listIdle`). A ship mid-task
    // never matches that predicate, so running work is never preempted. Rows for a ship not in the copy (left over
    // from a universe reset) are ignored here, with a log line, never deleted; a live tick has ended their task (meta#372).
    const fleetSymbols = walk.ships.map((s) => s.symbol);
    const stale = (await this.deps.tasks.listOtherShipSymbols(fleetSymbols)).filter((s) => !this.reportedStale.has(s));
    for (const symbol of stale) {
      this.reportedStale.add(symbol);
      console.warn(`automation-service: replan ignoring ship_task row for ${symbol}: not a ship of the stored copy`);
    }
    // A ship on a detour, or waiting at a yard for its purchase (meta#518), gets no new work.
    const idle = await this.deps.tasks.listIdle(fleetSymbols.filter((s) => !held.has(s)));
    // Each idle ship's snapshot comes from the tick's list (no ship read); one systems read per walk.
    const bySymbol = new Map(walk.ships.map((s) => [s.symbol, s]));
    const plannable: { task: ShipTask; ship: ShipSnapshot }[] = [];
    if (idle.length > 0) {
      const charted = await this.chartedOf(walk);
      for (const task of idle) {
        const ship = bySymbol.get(task.shipSymbol);
        if (ship !== undefined && (await this.inChartedSystem(ship, charted))) plannable.push({ task, ship });
      }
    }
    // Only when some idle ship may take a contract (meta#192) and can work one, in a charted system (meta#198): ships
    // all pinned away from contracts, or only probes, must not cause an accept. One pass for the tick, before the walk's
    // planner read when the replan opens the walk, so that read sees what discovery accepted.
    // Nor one that stands where it cannot get away (meta#456): the next that may and can takes the pass.
    // Nor does a ship outside CRUISE that left an offer for its mode use it up (meta#545).
    for (const { task, ship } of plannable) {
      if (!mayDiscoverWith(task, ship) || !(await this.deps.planner.canGetAway(ship, walk.systems, this.deps.clock.now()))) continue;
      // The pin is read again right before it.
      const fresh = await this.deps.tasks.get(task.shipSymbol);
      if (fresh === null || !mayDiscoverWith(fresh, ship)) break;
      walk.discovered = await this.discoverContracts(ship, walk);
      if (walk.discovered) break;
    }
    const plannerWalk = plannable.length > 0 ? await this.plannerWalkOf(walk) : null;
    // Greedy in walk order (meta#198 W5): each decision reads the spend the earlier ones committed. Each assignment's
    // failure is caught for that ship, like a walk step (meta#198 T1): the replan goes on to the remaining idle ships.
    if (plannerWalk !== null) for (const { task, ship } of plannable) await this.assignIsolated(task, ship, walk, plannerWalk);
    await this.deps.events.append("replan_executed", { reason, shipsConsidered: idle.length });
    return new Set(idle.map((t) => t.shipSymbol));
  }

  /** One idle ship's assignment inside a replan, its failure caught for that ship and counted in the replan's run. */
  private async assignIsolated(task: ShipTask, ship: ShipSnapshot, walk: Walk, plannerWalk: PlannerWalk): Promise<void> {
    try {
      await this.assignTarget(task, ship, walk, plannerWalk);
    } catch (err) {
      this.failedThisTick.add(REPLAN_STREAK); // a replan with a failed assignment keeps the replan's run
      if (alreadyRecorded(err, walk)) return;
      try {
        await this.recordStepFailure(err, "replan", ship.symbol);
      } catch (logErr) {
        console.error(`automation-service: could not record the failure of ${ship.symbol}'s assignment`, logErr);
      }
    }
  }

  /**
   * One ship's preview. `pin` is the stored row's, so the preview matches what live mode would decide (meta#192). Each
   * ship is previewed alone (nothing is claimed in shadow), so several may preview the same contract (meta#198 W8).
   */
  private async runShadowCycle(ship: ShipSnapshot, pin: TaskKind | null, walk: Walk): Promise<void> {
    const { planner, clock, state, events } = this.deps;
    if (!(await this.inChartedSystem(ship, await this.chartedOf(walk)))) return; // meta#198: no preview walks a system either
    const plannerWalk = await this.plannerWalkOf(walk);
    if (plannerWalk === null) return;
    const assignment = await planner.assignTarget({ ship, now: clock.now(), pin, fleet: walk.ships, walk: plannerWalk });
    // A switch back to live, a pause, or an abort mid-flight all mean this
    // decision is stale — fine to have computed (it's read-only), just not
    // worth logging as "what shadow just decided".
    if (state.getStatus() !== "armed" || state.getMode() !== "shadow") return;
    // Log only a change of decision (kind or target) per ship; the baseline moves once the row is written, so a failed append retries.
    const decision = shadowDecisionKey(assignment);
    if (decision !== this.lastShadowDecision.get(ship.symbol)) {
      await events.append("planner_shadow_assignment", assignment.detail);
      this.lastShadowDecision.set(ship.symbol, decision);
    }
    // A pin names another kind: a trade cannot be pinned yet.
    if (pin === null) await this.logShadowTrade(ship, walk, plannerWalk);
  }

  /** The trade Shadow would make (meta#483), logged when the best one changes. It reads stores only and starts nothing. */
  private async logShadowTrade(ship: ShipSnapshot, walk: Walk, plannerWalk: PlannerWalk): Promise<void> {
    const { planner, clock, state, events } = this.deps;
    if (ship.cargo.capacity <= 0) return;
    const opportunities = await this.opportunitiesOf(ship.nav.systemSymbol);
    // Unread says nothing about the trades: the last one stays the baseline.
    if (opportunities === null) return;
    const best = await planner.bestTrade({ ship, now: clock.now(), fleet: walk.ships, walk: plannerWalk, opportunities });
    if (state.getStatus() !== "armed" || state.getMode() !== "shadow") return;
    if (best === null) {
      this.lastShadowTrade.delete(ship.symbol);
      return;
    }
    const key = `${best.good}|${best.buyWaypointSymbol}|${best.sellWaypointSymbol}`;
    if (key === this.lastShadowTrade.get(ship.symbol)) return;
    await events.append("planner_shadow_trade", {
      shipSymbol: ship.symbol,
      systemSymbol: ship.nav.systemSymbol,
      good: best.good,
      buyWaypoint: best.buyWaypointSymbol,
      sellWaypoint: best.sellWaypointSymbol,
      units: best.units,
      buyPrice: best.purchasePrice,
      sellPrice: best.sellPrice,
      buyReadAt: best.buyReadAt,
      sellReadAt: best.sellReadAt,
      expectedProfit: Math.round(best.profit),
      hours: best.hours,
      creditsPerHour: Math.round(best.creditsPerHour),
    });
    this.lastShadowTrade.set(ship.symbol, key);
  }

  /** Null where market-service did not answer: no trade options, and nothing else is touched. */
  private opportunitiesOf(system: string): Promise<TradeOpportunity[] | null> {
    const now = this.deps.clock.now().getTime();
    const kept = this.opportunityReads.get(system);
    if (kept !== undefined && now - kept.at < OPPORTUNITIES_KEPT_MS) return kept.read;
    const read = this.deps.clients.getOpportunities(system).catch((err: unknown) => {
      logFailure("trade_opportunities_error", err);
      return null;
    });
    this.opportunityReads.set(system, { at: now, read });
    return read;
  }

  /** The systems navigation-service lists as charted: a store-only read (meta#198), once per walk, on first use. */
  private async chartedOf(walk: Walk): Promise<Set<string>> {
    if (walk.charted === undefined) {
      const systems = await this.deps.clients.getKnownSystems();
      walk.charted = new Set(systems.filter((s) => s.charted).map((s) => s.symbol));
    }
    return walk.charted;
  }

  /**
   * The planner's shared read for this walk (meta#198 W6): balance, knobs and calibration once per walk, on first use.
   * A failure there is one `mining_tick_error` (no ship named) and no planning for the rest of the walk; working ships
   * still advance.
   */
  private async plannerWalkOf(walk: Walk): Promise<PlannerWalk | null> {
    if (walk.planner === undefined) {
      try {
        walk.planner = await this.deps.planner.openWalk(walk.ships, walk.systems);
      } catch (err) {
        walk.planner = null;
        this.failedThisTick.add(FLEET_STREAK);
        await this.recordStepFailure(err, "tick", undefined);
      }
    }
    return walk.planner;
  }

  /**
   * Whether the planner may run for this ship (meta#198): only in a system navigation-service lists as charted, since
   * the planner's waypoint read of any other would make navigation-service walk SpaceTraders, and a failing walk would
   * be re-sent every tick. The autopilot never charts a system: opening it on the map does. A ship outside one logs
   * `planner_system_not_charted` once per spell (ship, system), from memory like `reportedNoTarget`.
   */
  private async inChartedSystem(ship: ShipSnapshot, charted: Set<string>): Promise<boolean> {
    const systemSymbol = ship.nav.systemSymbol;
    if (charted.has(systemSymbol)) {
      this.reportedUncharted.delete(ship.symbol);
      return true;
    }
    if (this.reportedUncharted.get(ship.symbol) !== systemSymbol) {
      await this.deps.events.append("planner_system_not_charted", { shipSymbol: ship.symbol, systemSymbol });
      this.reportedUncharted.set(ship.symbol, systemSymbol);
    }
    return false;
  }

  /**
   * Catches up on any contract SpaceTraders has on offer that this agent
   * hasn't seen yet — otherwise a fresh, higher-scoring contract could still
   * be unevaluated when a tick locks a ship into a mining target instead
   * (meta#11).
   *
   * Runs **once per tick**, before any assignment, rather than once per ship.
   * What is on offer is a property of the agent, not of whichever ship happens
   * to be idle, so N idle ships used to pay for N identical discovery passes
   * back to back inside a single tick — with the tick guard holding all other
   * dispatch until the last one finished.
   *
   * A failure here must not block mining: contracts are additive, never a
   * dependency.
   */
  /** True when this used up the tick's pass: false only where the next ship is to be asked (meta#545). */
  private async discoverContracts(ship: ShipSnapshot, walk: Walk): Promise<boolean> {
    const { clients, planner, events, contracts } = this.deps;
    try {
      let passedOn = false;
      await discoverAndEvaluateContracts({ pool: this.deps.pool, clock: this.deps.clock, contracts, events, clients, planner, ship, now: this.deps.clock.now(), isArmedLive: () => this.isArmedLive(), onMarketsRead: () => { walk.systems.clear(); }, onPassedOn: () => { passedOn = true; } });
      return !passedOn;
    } catch (err) {
      await events.append("contract_discovery_error", {
        request: logFailure("contract_discovery_error", err),
        failureKind: verdictOf(err),
      });
      return true;
    }
  }

  /**
   * The detour to a faction waypoint (meta#511), written with an assignment's checks under the row's lock: still Live,
   * not manual, still idle, and a pin that allows scouting. An ordinary scout task from here on.
   */
  private async sendOnDetour(
    ship: ShipSnapshot,
    waypoint: string,
    as: { event: string; shadow: boolean; actor: string | null } = { event: "negotiation_ship_sent", shadow: false, actor: null }
  ): Promise<boolean> {
    const { clock, confirmed, events, pool, state, tasks } = this.deps;
    const may = (): boolean => state.getStatus() === "armed" && state.getMode() === (as.shadow ? "shadow" : "live");
    await tasks.getOrCreate(ship.symbol);
    const written = await withTransaction(pool, async (client) => {
      const repo = new ShipTaskRepo(client, clock);
      const row = await repo.getForUpdate(ship.symbol);
      // Status and mode after the lock wait.
      if (!may() || row === null || row.manual || !isIdle(row)) return null;
      if ((await readTradeNote(client, ship.symbol)) !== null) return null; // meta#606: it moves nowhere either
      if (row.pinnedKind !== null && row.pinnedKind !== "scout") return null;
      await repo.save(startScoutTask(row, waypoint));
      // meta#518: in shadow the flight is one confirmed cycle, so this ship alone moves, for this one trip.
      return { cycle: as.shadow ? await startConfirmedCycle(client, clock, ship.symbol, { actor: as.actor, continued: false }) : null };
    });
    if (written === null) return false;
    if (written.cycle !== null) {
      // No await between the check and the registration.
      if (!may()) return false;
      confirmed.start(ship.symbol, written.cycle);
    }
    this.reportedNoTarget.delete(ship.symbol);
    this.dwell.drop(ship.symbol);
    if (ship.nav.status !== "IN_TRANSIT") this.dwell.open(ship.symbol, clock.now());
    await events.append(as.event, { shipSymbol: ship.symbol, waypoint });
    return true;
  }

  /**
   * meta#589: what the construction site of the ship's system has for it now, or null: the rule of the evaluation and
   * the press (`planConstruction`), on stored data only. Also says when the site's work is over. A failed read leaves
   * the ship to the planner's other work.
   */
  private async sitePick(ship: ShipSnapshot, walk: Walk, plannerWalk: PlannerWalk): Promise<SitePick | null> {
    const { planner, clients, clock, pool, tasks, contracts, marketIntel } = this.deps;
    const { systemSymbol } = ship.nav;
    const repo = new ConstructionRepo(pool, clock);
    if ((await repo.ships(systemSymbol)) === 0) return null;
    try {
      const now = clock.now();
      const context = await planner.walkContext(plannerWalk, systemSymbol, walk.ships);
      const [rows, listed, intel] = await Promise.all([tasks.listAll(), contracts.listAccepted(), marketIntel.getAll()]);
      const accepted = await planner.stillDeliverable(listed, now);
      const survey = await surveySite({
        clients,
        repo,
        planner,
        context,
        fleet: walk.ships,
        rows,
        accepted,
        marketIntel: intel,
        now,
        // Live has no confirmed cycles: every task on a row is driven.
        cycleState: () => "none",
      });
      if (survey === null) return null;
      if (survey.ended !== null && this.isArmedLive()) await repo.markEnded(systemSymbol, survey.waypoint, survey.ended);
      const pick = survey.plan.picks.find((p) => p.shipSymbol === ship.symbol);
      if (pick === undefined) return null;
      const { tradeSymbol, market, units, price } = pick;
      return { waypoint: survey.waypoint, order: { tradeSymbol, market, units, estimatedCost: units * price } };
    } catch (err) {
      if (!(err instanceof UpstreamCallError)) throw err;
      logFailure("construction_read_error", err);
      return null;
    }
  }

  /** The construction cycle, with an assignment's checks under the locks: the number first, then the ship's row. */
  private async assignConstruction(task: ShipTask, ship: ShipSnapshot, { waypoint, order }: SitePick): Promise<void> {
    const { clock, pool } = this.deps;
    const written = await withTransaction(pool, async (client) => {
      await lockNumber(client, ship.nav.systemSymbol);
      const repo = new ShipTaskRepo(client, clock);
      const row = await repo.getForUpdate(task.shipSymbol);
      if (!this.isArmedLive() || row === null || row.manual || row.pinnedKind !== null || !isIdle(row)) return false;
      if ((await readTradeNote(client, task.shipSymbol)) !== null) return false; // meta#606
      const next = await beginConstruction(client, clock, row, waypoint, order, ship);
      if (next === null) return false;
      await repo.save(next);
      return true;
    });
    if (written) this.reportedNoTarget.delete(task.shipSymbol);
  }

  /**
   * `ship` is the tick's snapshot; the caller checked its system is charted (meta#198). The reserve floor holds back the
   * spend committed by the whole copy fleet, read per decision, so an earlier claim of this walk counts.
   */
  private async assignTarget(task: ShipTask, ship: ShipSnapshot, walk: Walk, plannerWalk: PlannerWalk): Promise<void> {
    const { planner, clock, state, events, pool } = this.deps;

    this.dwell.drop(task.shipSymbol); // a new assignment is never timed from an earlier one's start
    const pin = task.pinnedKind;
    const site = await this.sitePick(ship, walk, plannerWalk);
    const assignment = await planner.assignTarget({ ship, now: clock.now(), pin, fleet: walk.ships, walk: plannerWalk });

    // "Don't start anything new while paused" applies here too: a pause,
    // abort, or switch to shadow landing during these awaits must stop the
    // in-flight decision from being persisted as a new live assignment.
    if (!this.isArmedLive()) {
      await events.append("planner_discarded_after_abort_or_pause", {
        shipSymbol: task.shipSymbol,
        status: state.getStatus(),
        mode: state.getMode(),
      });
      return;
    }

    // meta#589: the rule the proposals and the press ask too.
    if (site !== null && siteGoesBefore(assignment.kind)) {
      await this.assignConstruction(task, ship, site);
      return;
    }

    // A ship that cannot get away (meta#456) is news even where it was already reported idle.
    const noExit = assignment.detail.noExitInReach === true;
    const last = this.reportedNoTarget.get(task.shipSymbol);
    const spell = last?.pin === (pin ?? NO_PIN) ? last : undefined;

    // One transaction for every kind, opened by locking the ship's row: the
    // manual flag (meta#191) and the pin (meta#192) are re-read under that lock,
    // so a take or a pin committing while the planner decided is seen here, and
    // one committing after this lock is taken lets this one assignment stand
    // (no preemption). The row comes first and the contract second, the order
    // dropManualTask takes them in. `planner_assignment` is logged only once the checks pass.
    const outcome = await withTransaction(pool, async (client) => {
      const repo = new ShipTaskRepo(client, clock);
      const log = new EventLog(client, clock);
      const row = await repo.getForUpdate(task.shipSymbol);
      if (row?.manual === true) return "manual" as const;
      if (assignment.kind !== "none" && row !== null && row.pinnedKind !== null && row.pinnedKind !== taskKindOf(assignment.kind)) {
        return { pinChanged: row.pinnedKind };
      }

      if (assignment.kind === "none") {
        if (spell !== undefined && (spell.noExit || !noExit)) return "repeat" as const;
        await log.append("planner_assignment", assignment.detail);
        await log.append("planner_no_viable_target", {
          shipSymbol: task.shipSymbol,
          ...(pin !== null ? { pinnedKind: pin } : {}),
          ...(noExit ? { noExitInReach: true } : {}),
        });
        return "none" as const;
      }
      await log.append("planner_assignment", assignment.detail);
      switch (assignment.kind) {
        case "mine":
          await repo.save(startMiningTask(task, assignment.asteroidWaypoint));
          return "saved" as const;
        case "scout":
          await repo.save(startScoutTask(task, assignment.scoutWaypoint));
          return "saved" as const;
        case "contract": {
          // Both writes must land together (meta#30) — a crash between them would
          // otherwise leave the contract "assigned" with no ship_task pointing at
          // it, and assigned contracts are never re-offered to the planner.
          // The claim is guarded and the task is built from the row it returns:
          // `contract` is the planner's earlier read, and a refresh or another
          // ship may have changed it since (meta#279). Null: not ours any more,
          // the ship stays idle and is replanned next tick.
          const claimed = await new ContractRepo(client, clock).claim(
            assignment.contract.contractId,
            assignment.contract.putOffAt === undefined && !isHalfBought(assignment.contract) ? undefined : assignment.contract
          );
          if (claimed === null) return "claimLost" as const;
          await repo.save(startContractTask(task, claimed, ship));
          return "saved" as const;
        }
        default: {
          // Unlike `advance` and `cargoAtStake`, this switch returns void, so
          // TypeScript is content to let a missing arm fall straight through: a
          // new task kind would be planned, match nothing, save nothing, and
          // leave the ship idle to be replanned every tick with no event and no
          // error. This makes the omission a compile error instead.
          const unreachable: never = assignment;
          throw new Error(`planner returned an unknown assignment kind: ${JSON.stringify(unreachable)}`);
        }
      }
    });

    if (outcome === "manual") {
      await events.append("planner_discarded_manual_ship", { shipSymbol: task.shipSymbol });
    } else if (typeof outcome === "object") {
      await events.append("planner_discarded_pin_changed", {
        shipSymbol: task.shipSymbol,
        decidedKind: assignment.kind === "none" ? null : taskKindOf(assignment.kind),
        pinnedKind: outcome.pinChanged,
      });
    } else if (outcome === "none") {
      this.reportedNoTarget.set(task.shipSymbol, { pin: pin ?? NO_PIN, noExit });
    } else if (outcome !== "repeat") {
      this.reportedNoTarget.delete(task.shipSymbol);
      // A flight already under way is not in the row's travelled distance, so it would be measured as dock time.
      if (outcome === "saved" && assignment.kind !== "mine" && ship.nav.status !== "IN_TRANSIT") {
        this.dwell.open(task.shipSymbol, clock.now());
      }
    }
  }

  /**
   * A contract task whose deliver or fulfil the game refused may have been settled by hand (meta#304): `refreshFromGame`
   * never touches an `assigned` row and discovery runs on idle ticks only, which a working ship never has. Called from
   * the failure path only, so a healthy deliver or fulfil tick pays nothing; the purchase tick reads the copy itself
   * right before it buys (meta#353) and hands the outcome to `applyHandWork`. Reads agent-service's stored copy (no
   * game call). True when the failure was explained and applied; a copy that cannot be read, or shows nothing new, is
   * false and the failure counts as before.
   *
   * A contract that can no longer be delivered ends here (meta#601). The game must have refused, and the copy must
   * show the contract missing or past its deadline: a late copy cannot make either of a living one, since a deadline
   * never moves and a reconcile writes the game's whole list or nothing.
   */
  private async reconcileHandWork(task: ShipTask, ship: ShipSnapshot, err: unknown): Promise<boolean> {
    const { clients, contracts } = this.deps;
    if (task.taskKind !== "contract" || task.contractId === null) return false;
    if (task.phase !== "CONTRACT_DELIVER" && task.phase !== "CONTRACT_FULFILL") return false; // the only phases a hand delivery refuses
    const contractId = task.contractId;
    let outcome: HandWork | null;
    let dead: "missing" | "deadline-passed" | null = null;
    try {
      const [row, offered] = await Promise.all([contracts.get(contractId), clients.getContracts()]);
      const game = offered.find((c) => c.id === contractId);
      // Before the hand work's outcomes but `fulfilled`: what is left to deliver of a dead contract never will be.
      const verdict = verdictOf(err);
      if ((verdict === "rejected" || verdict === "malformed") && goneContract(game, this.deps.clock.now()) === "dead") {
        dead = game === undefined ? "missing" : "deadline-passed";
      }
      outcome = row === null || game === undefined ? null : decideHandWork(task, row, game);
    } catch {
      return false;
    }
    if (dead !== null) return this.endUndeliverable(task, ship, dead);
    if (outcome === null) return false;
    return this.applyHandWork(task, outcome);
  }

  /** The contract goes back and the ship is free; what it carries is ordinary cargo for its next work (meta#601). */
  private async endUndeliverable(task: ShipTask, ship: ShipSnapshot, reason: "missing" | "deadline-passed"): Promise<boolean> {
    if (!this.keepsResult(task)) return false;
    const { shipSymbol, contractId, tradeSymbol } = task;
    const unitsAboard = ship.cargo.inventory.find((i) => i.symbol === tradeSymbol)?.units ?? 0;
    this.dwell.drop(shipSymbol);
    await this.giveContractBack(task, ship, {
      task: idleTask(task),
      event: "contract_ended_undelivered",
      detail: { shipSymbol, contractId, reason, tradeSymbol, unitsAboard },
      expired: true,
    });
    return true;
  }

  /** Applies what the stored copy showed (meta#304, meta#353); true when the row or the task changed, false when the row moved on. */
  private async applyHandWork(task: ShipTask, outcome: HandWork): Promise<boolean> {
    const { events, clock, pool } = this.deps;
    const contractId = task.contractId;
    if (contractId === null || !this.keepsResult(task)) return false;

    const applied = await withTransaction(pool, async (client) => {
      const repo = new ContractRepo(client, clock);
      const tasks = new ShipTaskRepo(client, clock);
      switch (outcome.kind) {
        case "fulfilled":
          if (!(await repo.settleAssigned(contractId))) return false;
          await tasks.save(idleTask(task));
          await endConfirmedCycle(client, clock, task.shipSymbol, "completed");
          return true;
        case "delivered":
          await tasks.save({ ...task, phase: "CONTRACT_FULFILL", failureCount: 0, unrelatedFailureCount: 0 });
          return true;
        case "partlyDelivered":
          return repo.lowerOwedWhileAssigned(contractId, outcome.unitsRequired);
      }
    });
    if (!applied) return false;
    await events.append("contract_reconciled", { contractId, previousStatus: "assigned", by: "operator", reason: outcome.reason });
    return true;
  }

  /**
   * A real failure while working a target (not a planner/infra error — those
   * are caught by the loop's error handler).
   *
   * How much patience the target gets depends on *why* it failed.
   * `mine.failureRetryLimit` answers exactly one question — "is this target
   * not working out?" — and an unreachable service or a rejected credential is
   * no answer to it. Counting those against the target abandons good targets
   * across the whole fleet for a reason no reassignment can fix, which is the
   * failure auth-design decision 19 describes. They still count, a hundred
   * times more slowly, so nothing can be pinned forever on an upstream that is
   * never coming back.
   */
  private async handleTickFailure(task: ShipTask, err: unknown, ship?: ShipSnapshot): Promise<void> {
    const denied = await this.failTask(task, err, ship);
    // After the write above, never inside it: an abandon followed by a take would release a contract twice (meta#137).
    if (denied >= REPEATED_DENIED_THRESHOLD && this.keepsResult(task)) await this.takeShip(task, "repeated_denied");
  }

  /** A refused refuel the ship cannot do without (meta#634): the failure is recorded and the operator gets the ship. */
  private async strand(task: ShipTask, { refusal, flight, waypoint }: RefuelRefused): Promise<void> {
    this.failedThisTick.add(task.shipSymbol);
    await this.recordStepFailure(flight ?? refusal, "tick", task.shipSymbol);
    await this.takeShip(task, "refuel_refused", { waypoint });
  }

  /**
   * The autopilot takes a ship: whose own action keeps failing with the game's `denied` (meta#137), or whose trade
   * stayed unclear past the limit (meta#606), or that cannot fly on without a refused refuel (meta#634). The same flag,
   * the same task drop and the same skip as the operator's take, so a stale ship symbol after a universe reset stops
   * looping every tick. One transaction: flag, `ship_manual_control_taken` (only when the flag changed, with the
   * autopilot actor and the reason), then the idempotent drop. It never calls `settled()`: it runs inside the unit in
   * flight, so waiting would deadlock. A failure of the take is logged and ends nothing; the next denial retries it
   * (the caller's `>=`). Back to autopilot is the operator's route, unchanged.
   *
   * The wait for a connection and for the row can be long, so whether the autopilot is still live is asked again once
   * both are held (meta#424): after an abort or a switch to shadow nothing is written. A committed take ends the ship's
   * run of refusals, so a ship handed back is taken again only after five new ones.
   */
  private async takeShip(task: ShipTask, reason: "repeated_denied" | "trade_unclear" | "refuel_refused", stranded?: { waypoint: string }): Promise<void> {
    const { pool, clock } = this.deps;
    const { shipSymbol } = task;
    try {
      const taken = await withTransaction(pool, async (client) => {
        const repo = new ShipTaskRepo(client, clock);
        await repo.getForUpdate(shipSymbol);
        if (!this.keepsResult(task)) return false;
        const { changed } = await repo.takeManualControl(shipSymbol);
        if (changed) {
          await new EventLog(client, clock).append("ship_manual_control_taken", {
            shipSymbol,
            actor: AUTOPILOT_ACTOR,
            reason,
          });
          // With the hand-over or not at all: this event raises the operator's alert.
          if (stranded !== undefined) await new EventLog(client, clock).append(REFUEL_REFUSED, { shipSymbol, ...stranded });
        }
        await dropManualTask(client, clock, shipSymbol);
        return true;
      });
      if (taken) this.streaks.delete(shipSymbol);
    } catch (err) {
      console.error(`automation-service: taking ${shipSymbol} (${reason}) failed:`, err);
    }
  }

  /** Records the failure and applies the retry budget (abandon or keep); returns the ship's current denied count. */
  private async failTask(task: ShipTask, err: unknown, ship?: ShipSnapshot): Promise<number> {
    const { events, knobs, tasks, pool, clock } = this.deps;
    const shipSymbol = task.shipSymbol;
    const kind = verdictOf(err);
    // Which budget this failure is spent against. Both counters keep moving —
    // their sum is what lets the `consecutive_failures` alarm name a stuck
    // ship, whatever is stucking it — but they are separate numbers, because
    // one number cannot be spent against two budgets: three ticks of an outage
    // would otherwise leave the next genuine refusal one strike away from
    // abandoning a target it had never once failed against.
    const blamesTarget = kind === "internal" || !UNRELATED_FAILURE_KINDS.has(kind);
    const counted: ShipTask = {
      ...task,
      failureCount: task.failureCount + (blamesTarget ? 1 : 0),
      unrelatedFailureCount: task.unrelatedFailureCount + (blamesTarget ? 0 : 1),
    };
    this.failedThisTick.add(shipSymbol);
    const deniedCount = await this.recordStepFailure(err, "tick", shipSymbol, {
      failureCount: counted.failureCount,
      unrelatedFailureCount: counted.unrelatedFailureCount,
    });

    // Same discard invariant as the success path: an abort or a switch to
    // shadow mode mid-flight must stop this failure from mutating ship_task.
    if (!this.keepsResult(task)) return deniedCount;

    // Cargo already in the hold but not yet disposed of (extracted but not
    // sold, or purchased but not delivered) — abandoning the target now would
    // strand it with no code path back to selling or delivering it. Keep
    // retrying the same target instead while cargo is at stake.
    const cargoAtStake = this.cargoAtStake(task);

    // The whole branch: a failure that says nothing about the target buys the
    // ship a far longer budget on it, rather than none at all.
    const retryLimit =
      (await knobs.get("mine.failureRetryLimit")) * (blamesTarget ? 1 : UNRELATED_FAILURE_RETRY_MULTIPLIER);
    const spent = blamesTarget ? counted.failureCount : counted.unrelatedFailureCount;
    // Nor while its purchase or sale is unclear (meta#634): the gate books it, or hands the ship over after its limit.
    const unclear = (await readTradeNote(pool, shipSymbol)) !== null;
    if (spent < retryLimit || cargoAtStake || unclear) {
      await tasks.recordFailure(counted);
      return deniedCount;
    }
    // Goods bought for a contract are delivered before it is given up (meta#607); a task that fails on the way there
    // keeps it (`cargoAtStake`).
    if (ship !== undefined && task.taskKind === "contract" && task.tradeSymbol !== null && heldOf(ship, task.tradeSymbol) > 0 && LOADING_PHASES.has(task.phase)) {
      await tasks.save(toDelivery(task));
      await events.append("contract_purchase_skipped", { shipSymbol, contractId: task.contractId, reason: FAILING_DELIVERS });
      return deniedCount;
    }
    // meta#483: goods bought for a trade are sold; buying that keeps failing does not strand them.
    if (task.taskKind === "trade" && (task.trade?.unitsBought ?? 0) > 0) {
      await tasks.save({ ...leftTheStop(task), phase: "TRADE_TRAVEL_TO_SELL", waitingUntil: null, failureCount: 0, unrelatedFailureCount: 0 });
      await events.append("trade_buy_stopped", { shipSymbol, tradeSymbol: task.tradeSymbol, reason: "buying keeps failing" });
      return deniedCount;
    }
    // Release an abandoned contract back to the pool rather than leaving it
    // permanently "assigned" to a ship that's given up on it, owing what was
    // not delivered (meta#279). One transaction with the task save: after a crash
    // between them the row would be lowered while the task still counts the same units.
    await withTransaction(pool, async (client) => {
      if (task.taskKind === "contract" && task.contractId !== null) {
        await new ContractRepo(client, clock).release(task.contractId, task.unitsDelivered);
      }
      await new ShipTaskRepo(client, clock).save(idleTask(task));
      await endConfirmedCycle(client, clock, shipSymbol, "failed");
    });
    // Refused, not an outage: the same ship gets other work for a while (meta#457). Not on `malformed`: a rolling
    // deploy answers 404 and would hold half the fleet's targets.
    const target = task.contractId ?? task.asteroidWaypoint;
    if ((kind === "rejected" || kind === "internal") && target !== null) this.deps.planner.holdRefused(shipSymbol, target, clock.now());
    await events.append("mining_task_failed", {
      shipSymbol,
      asteroidWaypoint: task.asteroidWaypoint,
      contractId: task.contractId,
      failureCount: counted.failureCount,
      unrelatedFailureCount: counted.unrelatedFailureCount,
      failureKind: kind,
    });
    return deniedCount;
  }
}
