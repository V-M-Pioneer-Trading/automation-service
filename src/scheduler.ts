import type { Pool } from "pg";
import type { AutopilotState } from "./autopilotState";
import type { Clock } from "./clock";
import { discoverAndEvaluateContracts } from "./contractDiscovery";
import { decideHandWork } from "./contractHandWork";
import type { HandWork } from "./contractHandWork";
import { ContractRepo } from "./contractRepo";
import { DispatchLock } from "./dispatchLock";
import { describeFailure, logFailure } from "./failureDetail";
import { advanceContractTask, contractCargoAtStake, startContractTask } from "./contractTask";
import { EventLog } from "./eventLog";
import type { GameClients, ShipSnapshot, UpstreamFailureKind } from "./gameClients";
import { UNRELATED_FAILURE_KINDS, UpstreamCallError } from "./gameClients";
import { REPEATED_DENIED_EVENT } from "./fleetEvents";
import { IntervalLoop } from "./intervalLoop";
import type { KnobRepo } from "./knobs";
import { dropManualTask } from "./manualTaskDrop";
import type { MarketIntelRepo } from "./marketIntelRepo";
import { advanceMiningTask, miningCargoAtStake, startMiningTask } from "./miningTask";
import type { ObservationRepo } from "./observations";
import type { Planner, TargetAssignment } from "./planner";
import { taskKindOf } from "./planner";
import { advanceScoutTask, scoutCargoAtStake, startScoutTask } from "./scoutTask";
import { cannotDo } from "./shipCapability";
import type { ShipTask, TaskKind } from "./shipTaskRepo";
import { hasPendingWait, idleTask, isIdle, mayTakeContract, ShipTaskRepo } from "./shipTaskRepo";
import type { TickObservations, TickResult } from "./taskFsm";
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
 * service never asks for a forced refresh, so a scout pinned to that waypoint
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
 */
export const REPEATED_DENIED_THRESHOLD = 5;

/** Where a failure came from: the fleet replan, or everything else a tick does. */
type FailureSource = "tick" | "replan";

export interface FleetSchedulerDeps {
  state: AutopilotState;
  tasks: ShipTaskRepo;
  events: EventLog;
  clients: GameClients;
  clock: Clock;
  planner: Planner;
  knobs: KnobRepo;
  contracts: ContractRepo;
  marketIntel: MarketIntelRepo;
  observations: ObservationRepo;
  pool: Pool;
  shipSymbol: string;
  intervalMs: number;
  replanIntervalMs: number;
}

/**
 * Whether contract discovery (it accepts, so it spends) may run for this idle ship (meta#198): the pin allows contracts
 * (meta#192) and the stored ship can work one (`cannotDo`, meta#320). The caller has already checked the system is
 * charted. Known limit: an offer whose market or delivery point lies outside the taker's system is declined from there.
 */
const mayDiscoverWith = (row: ShipTask, ship: ShipSnapshot): boolean => mayTakeContract(row) && cannotDo(ship, "contract") === null;

/** What shadow mode compares between ticks: the kind of work and its target. The ship is fixed per service; the score detail never counts. */
function shadowDecisionKey(assignment: TargetAssignment): string {
  switch (assignment.kind) {
    case "mine": return `mine:${assignment.asteroidWaypoint}`;
    case "contract": return `contract:${assignment.contract.contractId}`;
    case "scout": return `scout:${assignment.scoutWaypoint}`;
    case "none": return "none";
  }
}

/**
 * Drives the configured ship's task — mining, contract or scout, whichever the
 * planner assigned — on a fixed interval.
 *
 * Runs while armed (full progression) or paused (only finishes an
 * already-dispatched wait, never starts a new action — that's what makes pause
 * take effect between steps instead of aborting mid-cycle). Stops entirely on
 * abort, and picks up again on re-arm.
 *
 * Every tick performs at most one atomic action for the ship: get a planner
 * assignment, dispatch one command, or resolve one elapsed wait. A ship with
 * no target gets one as its own tick's action, so a task whose cycle just
 * completed is re-targeted on its very next tick with no separate sweep.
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
  // Cross-process guard on ship dispatch; the loop's own guard only covers
  // this process overlapping itself. See dispatchLock.ts.
  private readonly dispatchLock: DispatchLock;
  // So standing by logs once per spell, not once per tick.
  private standbyLogged = false;
  // Runs of identical `denied` failures, one per source, so a stuck fleet is
  // reported instead of looping silently. Sources are kept apart because they
  // run at different rates: a replan fails once per replan interval with many
  // clean ticks between, and those clean ticks say nothing about the replan.
  // Only a clean outcome of the SAME source resets its run (a replan that
  // completes, a tick that completes), and so does any change of lifecycle
  // (pause, abort, re-arm, mode). In memory on purpose: a restart restarts it.
  private readonly deniedStreaks: Record<FailureSource, { key: string; count: number } | null> = { tick: null, replan: null };
  private failedThisTick = false;
  private replanError: unknown = null;
  private lifecycle: string | null = null;
  // The last decision shadow mode logged (meta#305), in memory only; null = nothing logged since the last arm, switch, pause or stop.
  private lastShadowDecision: string | null = null;
  // Stale rows already reported, so the replan logs each once, not every run.
  private readonly reportedStale = new Set<string>();
  // Pinned ships already reported as having nothing viable, ship -> the pin it was reported under (meta#192). A pinned
  // ship waiting for work gets one `planner_no_viable_target`, not two events every tick; an assignment or a changed
  // pin clears it. In memory on purpose, like the denied streaks: a restart reports once more.
  private readonly reportedNoTarget = new Map<string, TaskKind>();
  // Ships already reported as sitting in an uncharted system, ship -> that system (meta#198): one event per spell.
  private readonly reportedUncharted = new Map<string, string>();

  constructor(private readonly deps: FleetSchedulerDeps) {
    this.dispatchLock = new DispatchLock(deps.pool, `dispatch:${deps.shipSymbol}`);
    // Pre-FSM failures (getShip, the planner, a replan) land here rather than
    // in handleTickFailure, and during an outage they are most of them. They
    // carry the same verdict so nothing filtering on `failureKind` sees a
    // partial picture — they just never touch a target's retry budget,
    // because no target has been acted on yet.
    this.loop = new IntervalLoop(deps.intervalMs, () => this.runTick(), async (err) => {
      const source: FailureSource = err === this.replanError ? "replan" : "tick";
      if (source === "tick") this.failedThisTick = true;
      await deps.events.append("mining_tick_error", {
        shipSymbol: this.requestedShipOf(err),
        request: logFailure("mining_tick_error", err),
        failureKind: verdictOf(err),
      });
      await this.noteFailure(err, source);
    });
  }

  /** The ship the failure was about when the call said so, else the configured one. */
  private requestedShipOf(err: unknown): string {
    return (err instanceof UpstreamCallError ? err.requestedShip : undefined) ?? this.deps.shipSymbol;
  }

  private async runTick(): Promise<void> {
    const { state } = this.deps;
    // A change of lifecycle ends every run: a paused or aborted fleet is not
    // failing "in a row" with the armed one that follows it.
    const lifecycle = `${state.getStatus()}/${state.getMode() ?? "none"}`;
    if (lifecycle !== this.lifecycle) {
      this.lifecycle = lifecycle;
      this.lastShadowDecision = null;
      this.clearStreaks();
    }
    this.failedThisTick = false;
    await this.tick();
    // Reached only when the tick completed (a replan or getShip failure
    // throws past here). Shadow counts: its failures are real ones.
    if (!this.tickFailed() && state.getStatus() === "armed") this.deniedStreaks.tick = null;
  }

  private clearStreaks(): void {
    this.deniedStreaks.tick = null;
    this.deniedStreaks.replan = null;
  }

  /** A call, not a field read: the flag is set during awaits, which narrowing cannot see. */
  private tickFailed(): boolean {
    return this.failedThisTick;
  }

  /**
   * Counts a run of identical `denied` failures from one source and, at the
   * threshold (and at each further multiple of it, for a failure that never
   * clears), logs `repeated_denied_tripped`. The anomaly checker turns that
   * event into an anomaly, so dedupe cooldown, delivery and the stop guards are
   * the anomaly scheduler's own. Any other failure from the source breaks the
   * run. The tick source and the replan source count separately, so one
   * incident that fails both can page once from each: by design, they are two
   * different broken paths.
   */
  private async noteFailure(err: unknown, source: FailureSource): Promise<void> {
    // Nothing is recorded for a loop that was stopped or an aborted fleet.
    if (this.loop.stopped || this.deps.state.getStatus() === "aborted") return;
    if (verdictOf(err) !== "denied") {
      this.deniedStreaks[source] = null;
      return;
    }
    const symbol = this.requestedShipOf(err);
    const key = `${symbol}|${String(err)}`;
    const streak = this.deniedStreaks[source];
    const count = streak?.key === key ? streak.count + 1 : 1;
    this.deniedStreaks[source] = { key, count };
    // Every multiple, not just the first: a failure that outlasts the anomaly
    // cooldown must page again, and the cooldown dedupes the ones inside it.
    if (count % REPEATED_DENIED_THRESHOLD !== 0) return;
    await this.deps.events.append(REPEATED_DENIED_EVENT, {
      shipSymbol: symbol,
      configuredShipSymbol: this.deps.shipSymbol,
      source,
      request: describeFailure(err), // already logged in full by the mining_tick_error before it
      consecutiveFailures: count,
    });
  }

  start(): void {
    // A fresh arm is a fresh run: abort calls stop(), so no tick ever sees the
    // fleet as aborted, and re-arming an armed fleet changes no lifecycle.
    this.clearStreaks();
    this.lifecycle = null;
    this.lastShadowDecision = null;
    this.startedAt = this.deps.clock.now();
    this.loop.start();
  }

  /** Resolves only once any in-flight tick has finished, so an abort's response means nothing is still running. */
  async stop(): Promise<void> {
    // Drain first, then hand the lock over: releasing while a tick is still
    // dispatching would let another instance start driving the same ship
    // alongside it, which is the thing the lock exists to prevent.
    await this.loop.stop();
    await this.dispatchLock.release();
    this.standbyLogged = false;
    this.clearStreaks();
    this.lifecycle = null;
    this.lastShadowDecision = null;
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
   * Resolves once no tick is in flight, without starting one. The take route
   * awaits it after writing the flag (meta#191): the tick that read the ship
   * before the flag landed finishes its one action, as with pause, and every
   * later tick sees the flag, so once take answers nothing more is dispatched. Take and back
   * both drop the task only after it (meta#289), so the drop sees that tick's result rather
   * than being overwritten by it.
   */
  settled(): Promise<void> {
    return this.loop.settled();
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

  /** The one ship this scheduler dispatches; the pause-state read compares a row's ship against it. */
  get shipSymbol(): string {
    return this.deps.shipSymbol;
  }

  /**
   * True unless the operator has since aborted, or switched to shadow mode —
   * the two ways an already-in-flight live dispatch's result must be discarded
   * instead of persisted. Deliberately NOT status === "armed": pausing mid-flight
   * still lets that one in-flight result land (that's the whole point of pause
   * letting the current wait finish), so "paused" must stay a pass here too.
   */
  private isStillLive(): boolean {
    const { state } = this.deps;
    return state.getStatus() !== "aborted" && state.getMode() === "live";
  }

  private isArmedLive(): boolean {
    const { state } = this.deps;
    return state.getStatus() === "armed" && state.getMode() === "live";
  }

  async tick(): Promise<void> {
    const { state, tasks, clients, events, shipSymbol } = this.deps;
    const status = state.getStatus();
    if (status !== "armed" && status !== "paused") return;

    // Only one process may drive a ship. Another replica holding the lock
    // means this one stands by rather than double-dispatching alongside it.
    if (!(await this.dispatchLock.acquire())) {
      if (!this.standbyLogged) {
        this.standbyLogged = true;
        await events.append("dispatch_standby", { shipSymbol, reason: "another instance holds the dispatch lock" });
      }
      return;
    }
    this.standbyLogged = false;

    // A manual ship (meta#191) is the operator's: read-only lookup (never
    // getOrCreate), then no getShip, no planner, no shadow log, no dispatch.
    // Take already dropped the task (meta#289); in live mode a task still held, say after a take whose
    // drop failed, is dropped here as the backstop and its contract released;
    // shadow leaves the row alone (it never writes ship_task). While the only
    // ship this service dispatches is manual, replans and contract discovery
    // do not run either: both exist to put that ship to work.
    const current = await tasks.get(shipSymbol);
    if (current?.manual === true) {
      if (state.getMode() === "live" && !isIdle(current)) {
        await withTransaction(this.deps.pool, (client) => dropManualTask(client, this.deps.clock, shipSymbol));
      }
      return;
    }

    // Shadow mode (meta#21): run the planner's scoring cycle and log each changed
    // decision, but never touch ship_task or dispatch a ship action. Nothing is
    // ever "assigned", so the same cycle replays every tick — a continuous
    // preview of what live mode would do. Paused shadow does nothing, same as
    // paused live starts nothing new.
    if (state.getMode() === "shadow") {
      if (status === "armed") await this.runShadowCycle(current?.pinnedKind ?? null);
      return;
    }

    // A replan that considered this ship already spent its one action for
    // this tick (even a "no viable target" outcome); running the normal
    // dispatch as well would double-fire contract discovery's upstream calls.
    // A replan that didn't touch this ship must not block it, hence the set.
    if (status === "armed") {
      let replanned: Set<string> | null;
      try {
        replanned = await this.maybeReplan();
      } catch (err) {
        this.replanError = err; // so the loop's error handler files it under the replan source
        throw err;
      }
      if (replanned !== null) this.deniedStreaks.replan = null; // a replan ran to completion
      if (replanned?.has(shipSymbol)) return;
    }

    const task = await tasks.getOrCreate(shipSymbol);
    if (isIdle(task)) {
      if (status === "paused") return; // never start a new assignment while paused
      const idleShip = await clients.getShip(shipSymbol);
      // No planning, and so no discovery, outside a charted system (meta#198): the planner's waypoint read would walk it.
      if (!(await this.inChartedSystem(idleShip, await this.chartedSystems()))) return;
      // Not for a ship pinned away from contracts (meta#192), nor one that cannot work one (meta#198). The pin is read
      // again here: the row read above is older than the getShip await. Known limit: a pin committing during the accept
      // itself still lets that accept finish.
      const fresh = await tasks.get(shipSymbol);
      if (fresh !== null && mayDiscoverWith(fresh, idleShip)) await this.discoverContracts(idleShip);
      await this.assignTarget(task, idleShip, [idleShip]);
      return;
    }
    if (status === "paused" && !hasPendingWait(task)) return; // idle between steps
    // A wait that has not elapsed needs no ship read (meta#312). Same operator as resolveWaitIfElapsed; the clock only moves forward.
    if (task.waitingUntil !== null && this.deps.clock.now() < task.waitingUntil) return;

    const ship = await clients.getShip(shipSymbol);
    // A Pause landing during the awaits above must not start a new step (meta#197): the status read at the top of the
    // tick is stale by now. Only a recorded wait may still be resolved. An abort is not handled here: its dispatch
    // happens and the result is discarded below. The FSM's own awaits before its game call (a market read before a
    // sale) remain "the step in flight".
    if (this.deps.state.getStatus() === "paused" && !hasPendingWait(task)) return;
    let result: TickResult | null;
    try {
      result = await this.advance(task, ship);
    } catch (err) {
      // A refusal the stored copy explains (meta#304) is applied, not counted.
      if (await this.reconcileHandWork(task)) return;
      await this.handleTickFailure(task, err);
      return;
    }
    if (result === null) return; // still waiting

    // The dispatch already happened — it can't be un-sent — but an abort, or a
    // re-arm into shadow mode, during those awaits must still stop it from
    // taking further effect: no persisted phase transition, no event claiming
    // the (now shadow, or now stopped) autopilot did this.
    if (!this.isStillLive()) {
      await events.append("mining_discarded_after_abort", { shipSymbol, event: result.event });
      return;
    }

    // The contract FSM found the work done by hand before it bought (meta#353): apply that, keep the task, save and log
    // nothing of the step. An outcome that cannot be applied (the row moved on) is a counted failure, never a silent loop.
    if (result.handWork !== undefined) {
      if (!(await this.applyHandWork(task, result.handWork))) {
        await this.handleTickFailure(
          task,
          new Error(`hand work could not be applied: ${result.handWork.kind}, contract row not assigned or not lowerable`)
        );
      }
      return;
    }

    if (result.event === "contract_fulfilled" && task.contractId !== null) {
      await this.deps.contracts.setStatus(task.contractId, "fulfilled");
    }
    // Any successful action clears both consecutive-failure counts.
    await tasks.save({ ...result.task, failureCount: 0, unrelatedFailureCount: 0 });
    // Observations and the event land after the task write, so anything
    // reading them can trust the state they describe is already visible.
    await this.recordObservations(result.observations);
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
      case "contract":
        return contractCargoAtStake(task);
      case "scout":
        return scoutCargoAtStake(task);
    }
  }

  /** One FSM step for whatever kind of task the ship is running. */
  private async advance(task: ShipTask, ship: ShipSnapshot): Promise<TickResult | null> {
    const { clients, clock, contracts } = this.deps;
    const ctx = { task, ship, clients, clock};
    switch (task.taskKind) {
      case "mining":
        return advanceMiningTask(ctx);
      case "scout":
        return advanceScoutTask(ctx);
      case "contract": {
        const contract = task.contractId === null ? null : await contracts.get(task.contractId);
        if (contract === null) throw new Error(`contract ${String(task.contractId)} not found for ship ${task.shipSymbol}`);
        return advanceContractTask({ ...ctx, contract });
      }
    }
  }

  /**
   * Persists whatever this tick taught the fleet. Deliberately best-effort: a
   * failure here costs one data point for future calibration, and must never
   * turn a successful ship action into a failed tick.
   */
  private async recordObservations(observations: TickObservations | undefined): Promise<void> {
    if (observations === undefined) return;
    const { observations: repo, marketIntel, events, shipSymbol } = this.deps;
    try {
      if (observations.travel !== undefined) await repo.recordTravel(observations.travel);
      if (observations.refuel !== undefined) await repo.recordTravel(observations.refuel);
      if (observations.miningCycle !== undefined) await repo.recordMiningCycle({ shipSymbol, ...observations.miningCycle });
      if (observations.marketsRefreshed !== undefined) await marketIntel.record(observations.marketsRefreshed);
    } catch (err) {
      await events.append("observation_write_error", { request: logFailure("observation_write_error", err) });
    }
  }

  /**
   * Gates every replan trigger behind one shared debounce/interval clock. A
   * requested replan runs once replan.debounceSeconds has elapsed since the
   * last replan of any kind; the periodic fallback runs on replanIntervalMs
   * regardless, so a replan still happens even if nobody asks for one.
   */
  private async maybeReplan(): Promise<Set<string> | null> {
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

    // Re-scores every ship with no assigned target. A ship mid-task never
    // matches that predicate, so running work is never preempted.
    // Only ships this service dispatches. Rows for any other ship (left over
    // from a universe reset) are ignored, with a log line, never deleted.
    const dispatched = [this.deps.shipSymbol];
    const stale = (await this.deps.tasks.listOtherShipSymbols(dispatched)).filter((s) => !this.reportedStale.has(s));
    for (const symbol of stale) {
      this.reportedStale.add(symbol);
      console.warn(`automation-service: replan ignoring ship_task row for ${symbol}: not a ship this service dispatches`);
    }
    const idle = await this.deps.tasks.listIdle(dispatched);
    // One ship read per idle ship, reused by the discovery taker and the assignment; then one systems read per replan
    // (after the ship reads, so a replan whose ship read fails spends none).
    const read: { task: ShipTask; ship: ShipSnapshot }[] = [];
    for (const task of idle) read.push({ task, ship: await this.deps.clients.getShip(task.shipSymbol) });
    const plannable: { task: ShipTask; ship: ShipSnapshot }[] = [];
    if (read.length > 0) {
      const charted = await this.chartedSystems();
      for (const r of read) if (await this.inChartedSystem(r.ship, charted)) plannable.push(r);
    }
    // Only when some idle ship may take a contract (meta#192) and can work one, in a charted system (meta#198): ships
    // all pinned away from contracts, or only probes, must not cause an accept.
    const taker = plannable.find(({ task, ship }) => mayDiscoverWith(task, ship));
    if (taker !== undefined) {
      // One discovery pass for the whole replan, not one per ship. The pin is read again after the getShip await.
      const fresh = await this.deps.tasks.get(taker.task.shipSymbol);
      if (fresh !== null && mayDiscoverWith(fresh, taker.ship)) await this.discoverContracts(taker.ship);
    }
    // The ships read here are the fleet whose committed contract spend the floor holds back (meta#198).
    const fleet = plannable.map((p) => p.ship);
    for (const { task, ship } of plannable) await this.assignTarget(task, ship, fleet);
    await this.deps.events.append("replan_executed", { reason, shipsConsidered: idle.length });
    return new Set(idle.map((t) => t.shipSymbol));
  }

  /** `pin` is the stored row's, so the preview matches what live mode would decide (meta#192). */
  private async runShadowCycle(pin: TaskKind | null): Promise<void> {
    const { clients, planner, clock, state, events, shipSymbol } = this.deps;
    const ship = await clients.getShip(shipSymbol);
    if (!(await this.inChartedSystem(ship, await this.chartedSystems()))) return; // meta#198: no preview walks a system either
    const assignment = await planner.assignTarget({ ship, now: clock.now(), pin, fleet: [ship] });
    // A switch back to live, a pause, or an abort mid-flight all mean this
    // decision is stale — fine to have computed (it's read-only), just not
    // worth logging as "what shadow just decided".
    if (state.getStatus() !== "armed" || state.getMode() !== "shadow") return;
    // Log only a change of decision (kind or target); the baseline moves once the row is written, so a failed append retries.
    const decision = shadowDecisionKey(assignment);
    if (decision === this.lastShadowDecision) return;
    await events.append("planner_shadow_assignment", assignment.detail);
    this.lastShadowDecision = decision;
  }

  /** The systems navigation-service lists as charted: a store-only read (meta#198), once per tick, replan or preview. */
  private async chartedSystems(): Promise<Set<string>> {
    const systems = await this.deps.clients.getKnownSystems();
    return new Set(systems.filter((s) => s.charted).map((s) => s.symbol));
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
  private async discoverContracts(ship: ShipSnapshot): Promise<void> {
    const { clients, planner, events, contracts } = this.deps;
    try {
      await discoverAndEvaluateContracts({ contracts, events, clients, planner, ship, isArmedLive: () => this.isArmedLive() });
    } catch (err) {
      await events.append("contract_discovery_error", {
        request: logFailure("contract_discovery_error", err),
        failureKind: verdictOf(err),
      });
    }
  }

  /** `ship` is the caller's read, so one assignment costs one ship read; the caller checked its system is charted (meta#198). */
  private async assignTarget(task: ShipTask, ship: ShipSnapshot, fleet: readonly ShipSnapshot[]): Promise<void> {
    const { planner, clock, state, events, pool } = this.deps;

    const pin = task.pinnedKind;
    const assignment = await planner.assignTarget({ ship, now: clock.now(), pin, fleet });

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
        if (pin !== null && this.reportedNoTarget.get(task.shipSymbol) === pin) return "repeat" as const;
        await log.append("planner_assignment", assignment.detail);
        await log.append("planner_no_viable_target", { shipSymbol: task.shipSymbol, ...(pin !== null ? { pinnedKind: pin } : {}) });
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
          const claimed = await new ContractRepo(client, clock).claim(assignment.contract.contractId);
          if (claimed === null) return "saved" as const;
          await repo.save(startContractTask(task, claimed));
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
    } else if (outcome === "none" && pin !== null) {
      this.reportedNoTarget.set(task.shipSymbol, pin);
    } else if (outcome !== "repeat") {
      this.reportedNoTarget.delete(task.shipSymbol);
    }
  }

  /**
   * A contract task whose deliver or fulfil the game refused may have been settled by hand (meta#304): `refreshFromGame`
   * never touches an `assigned` row and discovery runs on idle ticks only, which a working ship never has. Called from
   * the failure path only, so a healthy deliver or fulfil tick pays nothing; the purchase tick reads the copy itself
   * right before it buys (meta#353) and hands the outcome to `applyHandWork`. Reads agent-service's stored copy (no
   * game call). True when the failure was explained and applied; a copy that cannot be read, or shows nothing new, is
   * false and the failure counts as before.
   */
  private async reconcileHandWork(task: ShipTask): Promise<boolean> {
    const { clients, contracts } = this.deps;
    if (task.taskKind !== "contract" || task.contractId === null) return false;
    if (task.phase !== "CONTRACT_DELIVER" && task.phase !== "CONTRACT_FULFILL") return false; // the only phases a hand delivery refuses
    const contractId = task.contractId;
    let outcome: HandWork | null;
    try {
      const [row, offered] = await Promise.all([contracts.get(contractId), clients.getContracts()]);
      const game = offered.find((c) => c.id === contractId);
      outcome = row === null || game === undefined ? null : decideHandWork(task, row, game);
    } catch {
      return false;
    }
    if (outcome === null) return false;
    return this.applyHandWork(task, outcome);
  }

  /** Applies what the stored copy showed (meta#304, meta#353); true when the row or the task changed, false when the row moved on. */
  private async applyHandWork(task: ShipTask, outcome: HandWork): Promise<boolean> {
    const { events, clock, pool } = this.deps;
    const contractId = task.contractId;
    if (contractId === null || !this.isStillLive()) return false;

    const applied = await withTransaction(pool, async (client) => {
      const repo = new ContractRepo(client, clock);
      const tasks = new ShipTaskRepo(client, clock);
      switch (outcome.kind) {
        case "fulfilled":
          if (!(await repo.settleAssigned(contractId))) return false;
          await tasks.save(idleTask(task));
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
  private async handleTickFailure(task: ShipTask, err: unknown): Promise<void> {
    const { events, knobs, tasks, pool, clock, shipSymbol } = this.deps;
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
    this.failedThisTick = true;
    await events.append("mining_tick_error", {
      shipSymbol: this.requestedShipOf(err),
      request: logFailure("mining_tick_error", err),
      failureKind: kind,
      failureCount: counted.failureCount,
      unrelatedFailureCount: counted.unrelatedFailureCount,
    });

    await this.noteFailure(err, "tick");

    // Same discard invariant as the success path: an abort or a switch to
    // shadow mode mid-flight must stop this failure from mutating ship_task.
    if (!this.isStillLive()) return;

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
    if (spent < retryLimit || cargoAtStake) {
      await tasks.recordFailure(counted);
      return;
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
    });
    await events.append("mining_task_failed", {
      shipSymbol,
      asteroidWaypoint: task.asteroidWaypoint,
      contractId: task.contractId,
      failureCount: counted.failureCount,
      unrelatedFailureCount: counted.unrelatedFailureCount,
      failureKind: kind,
    });
  }
}
