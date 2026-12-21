import type { Clock } from "./clock";
import type { ContractRepo } from "./contractRepo";
import type { GameClients } from "./gameClients";
import type { MarketIntelRepo } from "./marketIntelRepo";
import type { EvaluationCurrent, EvaluationOption, Planner } from "./planner";
import { contextOf } from "./planner";
import { cannotDo } from "./shipCapability";
import type { ShipTask, ShipTaskRepo, TaskKind } from "./shipTaskRepo";
import type { ShipSnapshot } from "./gameClients";

/**
 * Evaluate (meta#192): for the ships an operator names, what each kind of work
 * is worth to each ship now, and what the ship is doing, in the planner's own
 * currency. A read: it changes nothing, writes nothing and logs nothing.
 *
 * **It makes no game call.** Every read it makes is answered from a store: the
 * ships from agent-service's copy (`getShips`), the systems from
 * navigation-service's list (`getKnownSystems`), and a system's waypoints only
 * for a system that list shows as charted, which navigation-service serves
 * from its cache (an uncharted one would make it walk SpaceTraders). Nothing
 * else is ever called: no market read, no contract read, no ship read, no action.
 * A ship in a system that is not charted answers "system-not-charted", with no
 * options, rather than costing a walk. The call counts are pinned in the test.
 */

/** How many distinct ships one evaluation takes: a fixed bound on the work one request can ask for, not a knob. */
export const MAX_EVALUATED_SHIPS = 100;

export type EvaluationStatus = "evaluated" | "manual" | "unknown-ship" | "system-not-charted";

/** A kind of work the stored ship cannot do (meta#320), and why, in the words the pin refusal uses. */
export interface UnableKind {
  kind: TaskKind;
  reason: string;
}

const KINDS: TaskKind[] = ["mining", "contract", "scout"];

const unableOf = (ship: ShipSnapshot): UnableKind[] =>
  KINDS.flatMap((kind) => {
    const reason = cannotDo(ship, kind);
    return reason === null ? [] : [{ kind, reason }];
  });

export interface ShipEvaluation {
  shipSymbol: string;
  /** "evaluated"; "manual" (the operator flies it, no options); "unknown-ship" (not in the stored copy); "system-not-charted" (its system's waypoints are not stored, no options). */
  status: EvaluationStatus;
  pinnedKind: TaskKind | null;
  /** What the ship is doing now; null when it has no task. */
  current: EvaluationCurrent | null;
  /** One per kind of work with something worthwhile, best first, at most three. */
  options: EvaluationOption[];
  /** The kinds the stored ship cannot do, with the reason; their options are left out. Empty for a ship that can do all and for an unknown ship; set for every ship in the copy, whatever the status. */
  unable: UnableKind[];
}

export interface EvaluationDeps {
  clients: GameClients;
  planner: Planner;
  tasks: ShipTaskRepo;
  contracts: ContractRepo;
  marketIntel: MarketIntelRepo;
  clock: Clock;
}

/** `symbols` are distinct and already validated; the answer is in their order. */
export async function evaluateShips(deps: EvaluationDeps, symbols: string[]): Promise<ShipEvaluation[]> {
  const { clients, planner, tasks, contracts, marketIntel, clock } = deps;
  const [copy, systems, rows] = await Promise.all([clients.getShips(), clients.getKnownSystems(), tasks.listFor(symbols)]);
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
    ...systemsNeeded.map((system) => clients.getSystemWaypoints(system)),
  ]);
  const contexts = new Map(systemsNeeded.map((system, i) => [system, contextOf(system, walks[i], shared)]));
  const now = clock.now();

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
    const { current, options } = planner.evaluateShip({ ship, task, taskContract, context, accepted, marketIntel: intel, now });
    out.push({ shipSymbol: symbol, status: "evaluated", pinnedKind: task?.pinnedKind ?? null, current, options, unable: unableOf(ship) });
  }
  return out;
}
