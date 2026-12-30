import type { Clock } from "./clock";
import { goneContract } from "./contractDiscovery";
import type { ContractRecord, ContractRepo } from "./contractRepo";
import { logFailure } from "./failureDetail";
import type { GameReads } from "./gameClients";
import type { MarketIntelRepo } from "./marketIntelRepo";
import type { EvaluationCurrent, EvaluationOffOption, EvaluationOption, EvaluationProposal, Planner } from "./planner";
import { contextOf } from "./planner";
import { claimedMarkets } from "./scoutTask";
import { unableOf } from "./shipCapability";
import type { ShipTask, ShipTaskRepo, TaskKind } from "./shipTaskRepo";
import type { UnableKind } from "./shipCapability";

/**
 * Evaluate (meta#192): for the ships an operator names, what each kind of work
 * is worth to each ship now, and what the ship is doing, in the planner's own
 * currency. A read: it changes nothing, writes nothing and logs nothing.
 *
 * **It makes no game call.** Every read it makes is answered from a store: the
 * ships from agent-service's copy (`getShips`), the systems from
 * navigation-service's list (`getKnownSystems`), and a system's waypoints only
 * for a system that list shows as charted, which navigation-service serves
 * from its cache (an uncharted one would make it walk SpaceTraders). Each
 * marketplace of such a system is asked for its stored market row, without a
 * token, so it cannot reach the game (meta#394). While a contract is accepted,
 * one read of the copy's contracts (meta#484). Nothing else is ever called:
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
  /** What the planner would assign to the ship now (meta#484); null when nothing, and for a ship that has a task or was not evaluated. Always sent. */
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
  /** Every ship's `stamp` (confirmedCycles.ts). */
  stamps: () => Promise<(shipSymbol: string) => string>;
}

/**
 * The accepted contracts that can still be delivered (meta#484): one the stored copy shows missing, fulfilled or past its
 * deadline is not offered. A failed read filters nothing, so the rest of the answer survives it.
 * The planner's own assignment does not filter (meta#473).
 */
async function deliverable(clients: GameReads, accepted: ContractRecord[], now: Date): Promise<ContractRecord[]> {
  if (accepted.length === 0) return accepted;
  try {
    const stored = new Map((await clients.getContracts()).map((c) => [c.id, c]));
    return accepted.filter((r) => goneContract(stored.get(r.contractId), now) === "live");
  } catch (err) {
    logFailure("planner_evaluation_contracts_error", err);
    return accepted;
  }
}

/** `symbols` are distinct and already validated; the answer is in their order. */
export async function evaluateShips(deps: EvaluationDeps, symbols: string[]): Promise<ShipEvaluation[]> {
  const { clients, planner, tasks, contracts, marketIntel, clock } = deps;
  // First, so a cycle that changes during the reads below leaves an old stamp on the answer, never a new one on old data.
  const stampOf = await deps.stamps();
  const [copy, systems, rows] = await Promise.all([clients.getShips(), clients.getKnownSystems(), tasks.listAll()]);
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
  const offered = await deliverable(clients, accepted, now);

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
    // `evaluateShip` drops the kinds `cannotDo` refuses itself, by the rule `assignTarget` masks them with (meta#198).
    const { current, options, offOptions, proposal } = planner.evaluateShip({ ship, task, taskContract, context, accepted: offered, marketIntel: intel, claimedMarkets: claimedMarkets(rows, symbol, copy), now });
    out.push({ shipSymbol: symbol, status: "evaluated", pinnedKind: task?.pinnedKind ?? null, current, options, offOptions, stamp: stampOf(symbol), proposal, unable: unableOf(ship) });
  }
  return out;
}
