/**
 * @file The press (meta#484): the operator confirms one cycle of one ship in armed shadow. It judges by the
 * evaluation's own answer, writes the task and registers the cycle; it sends nothing, the next tick does.
 *
 * **Order**: the repeat of the press that started the running cycle, mode, stamp and manual, then the stored reads, then
 * the step in flight (`settled`), then one bounded entry on the lifecycle queue, where everything that could have moved
 * is checked again under the row lock. Presses run one at a time, so two cannot both pass the reserve floor.
 */
import type { Pool, PoolClient } from "pg";
import type { AutopilotLifecycle } from "./autopilotLifecycle";
import type { AutopilotState } from "./autopilotState";
import type { Clock } from "./clock";
import {
  endConfirmedCycle,
  readJudgedRow,
  stampValue,
  startConfirmedCycle,
  type ConfirmedCycles,
  type JudgedRow,
  type PressIdentity,
} from "./confirmedCycles";
import { lockNumber } from "./construction";
import { startConstructionTask } from "./constructionTask";
import { EventLog } from "./eventLog";
import { goneContract } from "./goneContract";
import type { ConstructionOrderView } from "./planner";
import { isHalfBought } from "./contractFigures";
import { ContractRepo, type TakeUp } from "./contractRepo";
import { SELL_PHASES, startContractTask } from "./contractTask";
import { asTheGameHasIt, evaluateShips, heldOf, UNBOUGHT_PHASES, type CopyReads, type EvaluationDeps } from "./evaluation";
import type { Contract, ShipSnapshot } from "./gameClients";
import { startMiningTask } from "./miningTask";
import type { FleetScheduler } from "./scheduler";
import { startScoutTask } from "./scoutTask";
import { idleTask, isIdle, ShipTaskRepo, type ShipTask } from "./shipTaskRepo";
import { inTransaction } from "./transaction";

export interface PressRequest extends PressIdentity {
  /** Pressed as the proposal, not as another option. */
  proposal: boolean;
}

export type Press = (shipSymbol: string, request: PressRequest, actor: string | null) => Promise<void>;

export type PressRefusalCode =
  | "disarmed"
  | "live"
  | "paused"
  | "outdated"
  | "manual"
  | "unknown-ship"
  | "already-running"
  | "system-not-charted"
  | "cannot-do"
  | "pinned"
  | "proposal-changed"
  | "not-offered";

/** A refused press: nothing was written, and the message is the code. */
export class PressRefusal extends Error {
  constructor(readonly code: PressRefusalCode) {
    super(code);
  }
}

/** The write ran into a lock or took too long: nothing was written. */
export class PressBusy extends Error {
  constructor() {
    super("the database is busy; try again shortly");
  }
}

/** An abort waits behind the press's write, so the write is bounded. Fixed, not knobs. */
const WRITE_TIMEOUT = "2s";
/** Postgres: lock_not_available, query_canceled. */
const TIMEOUT_CODES: ReadonlySet<unknown> = new Set(["55P03", "57014"]);

export interface PressDeps {
  evaluation: EvaluationDeps;
  pool: Pool;
  clock: Clock;
  state: AutopilotState;
  lifecycle: AutopilotLifecycle;
  scheduler: FleetScheduler;
  confirmed: ConfirmedCycles;
}

/** What the reads decided, to be written if nothing moved. */
interface Decision {
  judged: JudgedRow;
  /** The press names the interrupted task itself. */
  continued: boolean;
  /** An interrupted contract fulfilled by hand: its cycle ends and the press is refused. */
  settled: boolean;
  ship: ShipSnapshot;
  contracts: Map<string, Contract>;
  /** What a put-off contract is taken up again with (meta#607). */
  takeUp?: TakeUp;
  /** What a construction cycle brings (meta#589), as the evaluation proposed it. */
  order?: ConstructionOrderView;
}

export function createPress(deps: PressDeps): Press {
  const { pool, state, confirmed, scheduler, lifecycle } = deps;
  const tasks = deps.evaluation.tasks;
  let queue: Promise<unknown> = Promise.resolve();

  const requireShadow = (): void => {
    const status = state.getStatus();
    if (status !== "armed" && status !== "paused") throw new PressRefusal("disarmed");
    if (state.getMode() === "live") throw new PressRefusal("live");
    if (status === "paused") throw new PressRefusal("paused");
  };

  /** The row checks that need no upstream read; also made again under the lock. */
  const requireCurrent = (shipSymbol: string, request: PressRequest, row: JudgedRow, task: ShipTask | null): void => {
    if (stampValue(row.confirmStamp, confirmed.runs(shipSymbol, row.cycleId)) !== request.stamp) throw new PressRefusal("outdated");
    if (task?.manual === true) throw new PressRefusal("manual");
  };

  async function judge(shipSymbol: string, request: PressRequest): Promise<Decision> {
    // The row first: a step that moves it during the reads below is then seen under the lock.
    const judged = await readJudgedRow(pool, shipSymbol);
    const task = await tasks.get(shipSymbol);
    requireCurrent(shipSymbol, request, judged, task);

    // Read here, so that a failed read is the press's answer: the evaluation would go on without the contracts.
    const { clients, clock } = deps.evaluation;
    const [ships, contracts] = await Promise.all([clients.getShips(), clients.getContracts()]);
    const reads: CopyReads = { ships, contracts };
    const [evaluation] = await evaluateShips(deps.evaluation, [shipSymbol], reads);

    const ship = ships.find((s) => s.symbol === shipSymbol);
    if (ship === undefined) throw new PressRefusal("unknown-ship");
    if (confirmed.runs(shipSymbol, judged.cycleId)) throw new PressRefusal("already-running");
    if (evaluation.status === "system-not-charted") throw new PressRefusal("system-not-charted");
    if (evaluation.unable.some((u) => u.kind === request.kind)) throw new PressRefusal("cannot-do");
    if (evaluation.pinnedKind !== null && evaluation.pinnedKind !== request.kind) throw new PressRefusal("pinned");

    const stored = new Map(contracts.map((c) => [c.id, c]));
    const continued =
      task !== null && !isIdle(task) && task.taskKind === request.kind && request.target === (task.contractId ?? task.asteroidWaypoint);
    const decision: Decision = { judged, continued, settled: false, ship, contracts: stored, order: evaluation.proposal?.construction };
    if (continued && request.kind === "contract" && goneContract(stored.get(request.target), clock.now()) === "fulfilled") {
      return { ...decision, settled: true };
    }

    const names = (o: { kind: string; target: string } | null | undefined): boolean => o?.kind === request.kind && o.target === request.target;
    if (request.proposal && !names(evaluation.proposal)) throw new PressRefusal("proposal-changed");
    // The interrupted task is offered only as the proposal, which the evaluation sets to it where it can go on.
    const offered = continued
      ? names(evaluation.proposal)
      : names(evaluation.proposal) || [...evaluation.options, ...(evaluation.offOptions ?? [])].some(names);
    if (!offered) throw new PressRefusal("not-offered");

    if (request.kind === "contract" && !continued) {
      const row = await deps.evaluation.contracts.get(request.target);
      if (row !== null && (row.putOffAt !== undefined || isHalfBought(row))) {
        const { planner } = deps.evaluation;
        const context = await planner.loadContext(ship.nav.systemSymbol, ships);
        // The units and deadline as the evaluation judged them.
        const takeUp = asTheGameHasIt(row, stored.get(request.target), clock.now())
          .map((r) => planner.takenUp(r, ship, clock.now(), context))
          .at(0);
        if (takeUp !== undefined && takeUp !== null) return { ...decision, takeUp };
        // A half-bought contract never put off goes as its row stands (`scoreContracts`).
        if (row.putOffAt !== undefined) throw new PressRefusal("not-offered");
      }
    }
    return decision;
  }

  /** The units the stored copy still owes; null when it does not say. */
  const owedIn = (contracts: Map<string, Contract>, contractId: string): number | null => {
    const delivery = contracts.get(contractId)?.terms.deliver.at(0);
    return delivery === undefined ? null : delivery.unitsRequired - delivery.unitsFulfilled;
  };

  /** The interrupted task as it goes on: owed units lowered to the game's, and no second purchase in the cycle. */
  async function continuation(client: PoolClient, task: ShipTask, decision: Decision): Promise<ShipTask> {
    if (task.taskKind !== "contract" || task.contractId === null) return task;
    const owed = owedIn(decision.contracts, task.contractId);
    if (owed === null) return task;
    // The task counts its own deliveries inside `units_required`.
    await new ContractRepo(client, deps.clock).lowerOwedWhileAssigned(task.contractId, task.unitsDelivered + Math.max(owed, 0));
    const at = (phase: ShipTask["phase"]): ShipTask => ({ ...task, phase, waitingUntil: null });
    if (owed <= 0) return at("CONTRACT_FULFILL");
    // A selling leg goes on as it is (meta#452): its market is not the procurement market yet.
    if (!UNBOUGHT_PHASES.has(task.phase) || SELL_PHASES.has(task.phase)) return task;
    if (heldOf(decision.ship, task.tradeSymbol) > 0) return at("CONTRACT_TRAVEL_TO_DESTINATION");
    // A purchase was sent and none of it is aboard: the delivery step skips, which ends the cycle.
    return decision.judged.boughtCycle !== null && decision.judged.boughtCycle === task.cycleId ? at("CONTRACT_DELIVER") : task;
  }

  /** Ends the interrupted task other work replaces: its contract goes as a gone ship's does. */
  async function replace(client: PoolClient, task: ShipTask, decision: Decision): Promise<void> {
    if (task.taskKind === "contract" && task.contractId !== null) {
      const contracts = new ContractRepo(client, deps.clock);
      const gone = goneContract(decision.contracts.get(task.contractId), deps.clock.now());
      if (gone === "live") await contracts.release(task.contractId, task.unitsDelivered);
      if (gone === "fulfilled") await contracts.settleAssigned(task.contractId);
    }
    await endConfirmedCycle(client, deps.clock, task.shipSymbol, "replaced");
  }

  async function begin(client: PoolClient, task: ShipTask, request: PressRequest, decision: Decision): Promise<ShipTask> {
    const idle = idleTask(task);
    if (request.kind === "construction") return beginConstruction(client, idle, request.target, decision);
    if (request.kind === "mining") return startMiningTask(idle, request.target);
    if (request.kind === "scout") return startScoutTask(idle, request.target);
    const contracts = new ContractRepo(client, deps.clock);
    const claimed = await contracts.claim(request.target, decision.takeUp);
    if (claimed === null) throw new PressRefusal("not-offered");
    const owed = Math.max(owedIn(decision.contracts, request.target) ?? claimed.unitsRequired, 0);
    await contracts.lowerOwedWhileAssigned(request.target, owed);
    return startContractTask(idle, { ...claimed, unitsRequired: Math.min(claimed.unitsRequired, owed) }, decision.ship);
  }

  /**
   * meta#589: under the lock of the system's number, so that it cannot change between the check and the write. The
   * units are checked again before every purchase.
   */
  async function beginConstruction(client: PoolClient, task: ShipTask, site: string, decision: Decision): Promise<ShipTask> {
    const { order, ship } = decision;
    if (order === undefined) throw new PressRefusal("not-offered");
    const { rows } = await client.query<{ ships: number }>("SELECT ships FROM construction_setting WHERE system_symbol = $1 FOR UPDATE", [
      ship.nav.systemSymbol,
    ]);
    const working = await client.query(
      "SELECT 1 FROM ship_task WHERE construction_site = $1 AND task_kind = 'construction' AND NOT manual AND ship_symbol <> $2",
      [site, task.shipSymbol]
    );
    if (working.rows.length >= (rows.at(0)?.ships ?? 0)) throw new PressRefusal("not-offered");
    const { tradeSymbol, market, units, estimatedCost } = order;
    await new EventLog(client, deps.clock).append("construction_assigned", { shipSymbol: task.shipSymbol, waypoint: site, tradeSymbol, market, units });
    const price = units > 0 ? estimatedCost / units : 0;
    return startConstructionTask(task, { site, tradeSymbol, market, units, price }, ship);
  }

  /** The write, under the row lock. Returns the confirmed identity, or null when it only ended a settled cycle. */
  async function write(client: PoolClient, shipSymbol: string, request: PressRequest, actor: string | null, decision: Decision) {
    await client.query(`SET LOCAL lock_timeout = '${WRITE_TIMEOUT}'`);
    await client.query(`SET LOCAL statement_timeout = '${WRITE_TIMEOUT}'`);
    requireShadow();
    // meta#589: the number's lock before the ship's row, the order every transaction that takes both keeps.
    if (request.kind === "construction") await lockNumber(client, decision.ship.nav.systemSymbol);
    const repo = new ShipTaskRepo(client, deps.clock);
    await repo.getOrCreate(shipSymbol); // rolled back with a refusal
    const task = await repo.getForUpdate(shipSymbol);
    if (task === null) throw new Error("the row just created is gone");
    const row = await readJudgedRow(client, shipSymbol);
    requireCurrent(shipSymbol, request, row, task);
    if (task.pinnedKind !== null && task.pinnedKind !== request.kind) throw new PressRefusal("pinned");
    const { judged } = decision;
    const moved = (["cycleId", "boughtCycle", "contractId", "asteroidWaypoint"] as const).some((key) => row[key] !== judged[key]);
    // A ship that had no row had no phase either. A cycle started meanwhile would be a changed stamp (presses are serial).
    if (moved || (judged.phase !== null && row.phase !== judged.phase)) throw new PressRefusal("outdated");

    if (decision.settled) {
      // A task Live left has no cycle to end: nothing is written.
      if (row.confirmedCycle === null || task.contractId === null) return null;
      await new ContractRepo(client, deps.clock).settleAssigned(task.contractId);
      await repo.save(idleTask(task));
      await endConfirmedCycle(client, deps.clock, shipSymbol, "completed");
      return null;
    }
    if (decision.continued) {
      await repo.save(await continuation(client, task, decision));
    } else {
      if (!isIdle(task)) await replace(client, task, decision);
      await repo.save(await begin(client, task, request, decision));
    }
    return await startConfirmedCycle(client, deps.clock, shipSymbol, { actor, continued: decision.continued });
  }

  async function press(shipSymbol: string, request: PressRequest, actor: string | null): Promise<void> {
    await lifecycle.restored.catch(() => undefined);
    const before = await readJudgedRow(pool, shipSymbol);
    if (confirmed.repeats(shipSymbol, before.cycleId, request)) return;
    requireShadow();
    const decision = await judge(shipSymbol, request);
    await scheduler.settled();
    // Checked out before the queue entry: waiting for a connection must not hold up an abort.
    const client = await pool.connect();
    try {
      await lifecycle.exclusive(async () => {
        const cycle = await inTransaction(client, (c) => write(c, shipSymbol, request, actor, decision));
        // Committed first, registered before the entry ends: a crash between is an interrupted cycle.
        if (cycle !== null) confirmed.start(shipSymbol, cycle, request);
      });
    } catch (err) {
      if (TIMEOUT_CODES.has((err as { code?: unknown }).code)) throw new PressBusy();
      throw err;
    } finally {
      client.release();
    }
    if (decision.settled) throw new PressRefusal("not-offered");
  }

  return (shipSymbol, request, actor) => {
    const run = queue.then(() => press(shipSymbol, request, actor));
    queue = run.catch(() => undefined);
    return run;
  };
}
