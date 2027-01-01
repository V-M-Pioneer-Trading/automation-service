import type { Clock } from "./clock";
import type { ConstructionRepo } from "./construction";
import { surveyConstruction, type Survey } from "./constructionSurvey";
import type { ConfirmedCycleState } from "./pauseState";
import { goneContract } from "./goneContract";
import { SELL_PHASES } from "./contractTask";
import type { ContractRecord, ContractRepo } from "./contractRepo";
import { logFailure } from "./failureDetail";
import type { Contract, GameReads, ShipSnapshot } from "./gameClients";
import type { SiteWaitingReason } from "./constructionPlan";
import type { MarketIntel, MarketIntelRepo } from "./marketIntelRepo";
import type { EvaluationCurrent, EvaluationOffOption, EvaluationOption, EvaluationProposal, Planner } from "./planner";
import { contextOf, type DecisionContext } from "./planner";
import { breachesReserveFloor, floorCredits } from "./scoring";
import { claimedMarkets } from "./scoutTask";
import { cannotDo, unableOf } from "./shipCapability";
import type { ShipTask, ShipTaskRepo, TaskKind } from "./shipTaskRepo";
import type { UnableKind } from "./shipCapability";

/**
 * Evaluate (meta#192): for the ships an operator names, what each kind of work
 * is worth to each ship now, and what the ship is doing, in the planner's own
 * currency. A read: it changes nothing and writes nothing; only a failed contracts read is logged. The press
 * (press.ts, meta#484) judges by the same answer.
 *
 * **It makes no game call.** Every read it makes is answered from a store: the
 * ships from agent-service's copy (`getShips`), the systems from
 * navigation-service's list (`getKnownSystems`), and a system's waypoints only
 * for a system that list shows as charted, which navigation-service serves
 * from its cache (an uncharted one would make it walk SpaceTraders). Each
 * marketplace of such a system is asked for its stored market row, without a
 * token, so it cannot reach the game (meta#394). While a contract is accepted,
 * or an asked ship has an interrupted contract task, one read of the copy's contracts (meta#484). Nothing else is ever called:
 * no signed-in market read, no ship read, no action.
 * A ship in a system that is not charted answers "system-not-charted", with no
 * options, rather than costing a walk. The call counts are pinned in the test.
 */

/** How many distinct ships one evaluation takes: a fixed bound on the work one request can ask for, not a knob. */
export const MAX_EVALUATED_SHIPS = 100;

export type EvaluationStatus = "evaluated" | "manual" | "unknown-ship" | "system-not-charted";

export interface ShipEvaluation {
  shipSymbol: string;
  /** "evaluated"; "manual" (the operator flies it, no options); "unknown-ship" (not in the stored copy); "system-not-charted" (its system's waypoints are not stored, no options). */
  status: EvaluationStatus;
  pinnedKind: TaskKind | null;
  /** What the ship is doing now; null when it has no task. */
  current: EvaluationCurrent | null;
  /** One per kind of work with something worthwhile, best first, at most three. */
  options: EvaluationOption[];
  /** The options of the kinds switched off by a task weight of 0 (meta#484), best first; not part of `options` or its percentages. Always sent. */
  offOptions?: EvaluationOffOption[];
  /** Opaque; changes whenever a confirmed cycle of the ship is started, continued, interrupted or ended (meta#484). Always sent. */
  stamp?: string;
  /** What a press would start as the proposal (meta#484): the interrupted task where a press for it would be accepted, else what the planner would assign to an idle or interrupted ship; null when nothing, for a ship with a running cycle or a Live task, and for one not evaluated. Always sent. */
  proposal?: EvaluationProposal | null;
  /** The kinds the stored ship cannot do, with the reason; their options are left out. Empty for a ship that can do all and for an unknown ship; set for every ship in the copy, whatever the status. */
  unable: UnableKind[];
}

export interface EvaluationDeps {
  clients: GameReads;
  planner: Planner;
  tasks: ShipTaskRepo;
  contracts: ContractRepo;
  marketIntel: MarketIntelRepo;
  clock: Clock;
  construction: ConstructionRepo;
  /** Every ship's `stamp` (confirmedCycles.ts). */
  stamps: () => Promise<(shipSymbol: string) => string>;
  /** Whether a row's task is running, interrupted or neither (`confirmedCycleOf`). */
  cycleState: (task: ShipTask) => ConfirmedCycleState;
  /** Whether a purchase was sent for this cycle identity (`bought_cycle`). */
  purchaseSent: (shipSymbol: string, cycle: string | null) => Promise<boolean>;
}

/** What a caller that already read the copy hands in, so that a failed read is its own answer (the press: 502/503). */
export interface CopyReads {
  ships: ShipSnapshot[];
  contracts: Contract[];
}

/** The stored contracts by id, or null when they cannot be read, so the rest of the answer survives it. */
async function storedContracts(clients: GameReads): Promise<Map<string, Contract> | null> {
  try {
    return new Map((await clients.getContracts()).map((c) => [c.id, c]));
  } catch (err) {
    logFailure("planner_evaluation_contracts_error", err);
    return null;
  }
}

/** Contract phases before the purchase is confirmed: a continuation from here may still buy. */
export const UNBOUGHT_PHASES: ReadonlySet<string> = new Set([...SELL_PHASES, "CONTRACT_TRAVEL_TO_MARKET", "CONTRACT_PURCHASE"]);

/** Units of the contract good aboard. */
export const heldOf = (ship: ShipSnapshot, good: string | null): number => ship.cargo.inventory.find((i) => i.symbol === good)?.units ?? 0;

/**
 * An accepted contract as an offer: none when the copy shows it gone, else owing no more than the game still does. A row
 * can say more (a release after a failed save, a hand delivery no tick has seen), and the press judges by this. Never
 * 0 units, which would have no trip to score.
 */
export function asTheGameHasIt(record: ContractRecord, game: Contract | undefined, now: Date): ContractRecord[] {
  if (goneContract(game, now) !== "live") return [];
  const delivery = game?.terms.deliver.at(0);
  const dated = { ...record, deadline: game?.terms.deadline };
  if (delivery === undefined) return [dated];
  return [{ ...dated, unitsRequired: Math.min(record.unitsRequired, Math.max(delivery.unitsRequired - delivery.unitsFulfilled, 1)) }];
}

/**
 * Whether a press for the interrupted task itself is accepted (meta#484): the target still stands, and a
 * contract that has not bought yet passes the reserve floor, its own committed spend counted once. The pin and
 * `cannotDo` are the caller's.
 */
async function continuable(
  deps: EvaluationDeps,
  ship: ShipSnapshot,
  task: ShipTask,
  contract: ContractRecord | null,
  context: DecisionContext,
  stored: Map<string, Contract> | null
): Promise<boolean> {
  if (task.taskKind !== "contract") return context.routeWaypoints.some((w) => w.symbol === task.asteroidWaypoint);
  const game = task.contractId === null ? undefined : stored?.get(task.contractId);
  if (contract?.status !== "assigned" || stored === null || goneContract(game, deps.clock.now()) !== "live") return false;
  const delivery = game?.terms.deliver.at(0);
  const owed = delivery === undefined ? 0 : delivery.unitsRequired - delivery.unitsFulfilled;
  if (!UNBOUGHT_PHASES.has(task.phase) || owed <= 0 || heldOf(ship, task.tradeSymbol) > 0) return true;
  if (await deps.purchaseSent(task.shipSymbol, task.cycleId)) return true; // it delivers or ends; nothing is bought
  // No room is asked for: a hold other goods fill is sold first (meta#452).
  return !breachesReserveFloor({ currentCredits: floorCredits(context), estimatedCost: 0, reserveFloor: context.knobs["credit.reserveFloor"] });
}

/** One the copy shows missing, fulfilled or past its deadline is not offered; without a copy read nothing is filtered. */
const offeredAmong = (accepted: ContractRecord[], stored: Map<string, Contract> | null, now: Date): ContractRecord[] =>
  stored === null ? accepted : accepted.flatMap((r) => asTheGameHasIt(r, stored.get(r.contractId), now));

/**
 * meta#589: the one way a site is asked, for the proposals and for the construction read, so that the two cannot differ.
 * The ships are ranked by what the planner would earn with each, per hour, were it idle.
 */
async function surveySite(
  deps: EvaluationDeps,
  context: DecisionContext,
  input: { fleet: readonly ShipSnapshot[]; rows: ShipTask[]; accepted: ContractRecord[]; marketIntel: MarketIntel[]; now: Date }
): Promise<Survey | null> {
  const { clients, planner, construction, cycleState } = deps;
  const { fleet, rows, accepted, marketIntel, now } = input;
  const scoreOf = (ship: ShipSnapshot): number | null => {
    const asIdle = planner.evaluateShip({ ship, task: null, taskContract: null, context, accepted, marketIntel, claimedMarkets: claimedMarkets(rows, ship.symbol, fleet), now });
    const chosen = asIdle.proposal;
    return chosen === null ? null : (asIdle.options.find((o) => o.kind === chosen.kind && o.target === chosen.target)?.creditsPerHour ?? null);
  };
  return surveyConstruction({ clients, repo: construction, context, fleet, rows, cycleState, scoreOf });
}

/** Why places of a system's site stay empty, as the evaluation of its ships sees it. */
export async function waitingAtSite(deps: EvaluationDeps, systemSymbol: string): Promise<SiteWaitingReason | null> {
  const { clients, planner, tasks, contracts, marketIntel, clock } = deps;
  const fleet = await clients.getShips();
  const rows = await tasks.listAll();
  const [shared, accepted, intel, system] = await Promise.all([
    planner.loadShared(fleet),
    contracts.listAccepted(),
    marketIntel.getAll(),
    planner.loadSystem(systemSymbol),
  ]);
  const now = clock.now();
  const offered = offeredAmong(accepted, accepted.length === 0 ? null : await storedContracts(clients), now);
  const survey = await surveySite(deps, contextOf(systemSymbol, system, shared), { fleet, rows, accepted: offered, marketIntel: intel, now });
  return survey?.plan.waitingFor ?? null;
}

/** `symbols` are distinct and already validated; the answer is in their order. */
export async function evaluateShips(deps: EvaluationDeps, symbols: string[], reads?: CopyReads): Promise<ShipEvaluation[]> {
  const { clients, planner, tasks, contracts, marketIntel, clock } = deps;
  // First, so a cycle that changes during the reads below leaves an old stamp on the answer, never a new one on old data.
  const stampOf = await deps.stamps();
  // The other services first, then Postgres: a failed read of theirs leaves no query running behind the answer (meta#533).
  const [copy, systems] = await Promise.all([reads?.ships ?? clients.getShips(), clients.getKnownSystems()]);
  const rows = await tasks.listAll();
  const ships = new Map(copy.map((s) => [s.symbol, s]));
  const taskOf = new Map<string, ShipTask>(rows.map((t) => [t.shipSymbol, t]));
  const charted = new Set(systems.filter((s) => s.charted).map((s) => s.symbol));

  const answer = (shipSymbol: string, status: EvaluationStatus): ShipEvaluation => {
    const ship = ships.get(shipSymbol);
    return {
      shipSymbol,
      status,
      pinnedKind: taskOf.get(shipSymbol)?.pinnedKind ?? null,
      current: null,
      options: [],
      offOptions: [],
      stamp: stampOf(shipSymbol),
      proposal: null,
      unable: ship === undefined ? [] : unableOf(ship),
    };
  };

  // Which ships can be evaluated at all, before anything is read that only they need.
  const known = symbols.filter((s) => ships.has(s) && taskOf.get(s)?.manual !== true);
  const systemsNeeded = [...new Set(known.map((s) => ships.get(s)?.nav.systemSymbol ?? "").filter((sys) => charted.has(sys)))];
  if (systemsNeeded.length === 0) {
    return symbols.map((s) => answer(s, !ships.has(s) ? "unknown-ship" : taskOf.get(s)?.manual === true ? "manual" : "system-not-charted"));
  }

  const [shared, accepted, intel, ...walks] = await Promise.all([
    // The fleet whose committed contract spend the floor holds back: every ship of the copy (meta#198).
    planner.loadShared(copy),
    contracts.listAccepted(),
    marketIntel.getAll(),
    ...systemsNeeded.map((system) => planner.loadSystem(system)),
  ]);
  const contexts = new Map(systemsNeeded.map((system, i) => [system, contextOf(system, walks[i], shared)]));
  const now = clock.now();
  const interrupted = new Set(
    known.flatMap((s) => {
      const task = taskOf.get(s);
      return task !== undefined && deps.cycleState(task) === "interrupted" ? [s] : [];
    })
  );
  // One read, and only when something is judged by it.
  const needed = accepted.length > 0 || [...interrupted].some((s) => taskOf.get(s)?.taskKind === "contract");
  const stored = !needed ? null : reads !== undefined ? new Map(reads.contracts.map((c) => [c.id, c])) : await storedContracts(clients);
  // One the copy shows missing, fulfilled or past its deadline is not offered; a failed read filters nothing.
  const offered = offeredAmong(accepted, stored, now);

  // meta#589: only a system with ships set to its site is asked about.
  const sites = new Map<string, Survey>();
  for (const [system, context] of contexts) {
    if ((await deps.construction.ships(system)) === 0) continue;
    const survey = await surveySite(deps, context, { fleet: copy, rows, accepted: offered, marketIntel: intel, now });
    if (survey !== null) sites.set(system, survey);
  }

  const out: ShipEvaluation[] = [];
  for (const symbol of symbols) {
    const ship = ships.get(symbol);
    const task = taskOf.get(symbol) ?? null;
    if (ship === undefined) {
      out.push(answer(symbol, "unknown-ship"));
      continue;
    }
    if (task?.manual === true) {
      out.push(answer(symbol, "manual"));
      continue;
    }
    const context = contexts.get(ship.nav.systemSymbol);
    if (context === undefined) {
      out.push(answer(symbol, "system-not-charted"));
      continue;
    }
    // The contract the task works, by id and whatever its status: a working contract is `assigned`, which `listAccepted` leaves out.
    const taskContract = task?.taskKind === "contract" && task.contractId !== null ? await contracts.get(task.contractId) : null;
    // Other work would release an interrupted task's contract first, so what that contract has yet to buy is not held
    // back against it. Going on with it (`continuable`) and every other ship still count it.
    const replacing =
      taskContract !== null && interrupted.has(symbol)
        ? { ...context, committedCredits: await contracts.committedSpend(copy.filter((s) => s.symbol !== symbol), context.model.fuelCreditsPerUnitDistance) }
        : context;
    // `evaluateShip` drops the kinds `cannotDo` refuses itself, by the rule `assignTarget` masks them with (meta#198).
    const { current, options, offOptions, proposal: planned } = planner.evaluateShip({ ship, task, taskContract, context: replacing, accepted: offered, marketIntel: intel, claimedMarkets: claimedMarkets(rows, symbol, copy), now, interrupted: interrupted.has(symbol) });
    let proposal = planned;
    const survey = sites.get(ship.nav.systemSymbol);
    const pick = survey?.plan.picks.find((p) => p.shipSymbol === symbol);
    if (survey !== undefined && pick !== undefined) {
      const { tradeSymbol, market, units, price } = pick;
      proposal = { kind: "construction", target: survey.waypoint, construction: { tradeSymbol, market, units, estimatedCost: units * price } };
    }
    if (task !== null && interrupted.has(symbol)) {
      const target = task.taskKind === "contract" ? task.contractId : task.asteroidWaypoint;
      const allowed = cannotDo(ship, task.taskKind) === null && (task.pinnedKind === null || task.pinnedKind === task.taskKind);
      // Without the contracts there is no telling which of the two it would be.
      if (task.taskKind === "contract" && stored === null) proposal = null;
      else if (target !== null && allowed && (await continuable(deps, ship, task, taskContract, context, stored))) proposal = { kind: task.taskKind, target };
    }
    out.push({ shipSymbol: symbol, status: "evaluated", pinnedKind: task?.pinnedKind ?? null, current, options, offOptions, stamp: stampOf(symbol), proposal, unable: unableOf(ship) });
  }
  return out;
}
