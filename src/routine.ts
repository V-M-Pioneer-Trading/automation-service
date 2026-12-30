import type { ContractRecord } from "./contractRepo";
import type { ContractPhase, MiningPhase, ScoutPhase, ShipTask, TaskKind, TaskPhase } from "./shipTaskRepo";
import { idleTask } from "./shipTaskRepo";
import type { TaskContext, TickResult } from "./taskFsm";
import { sellsFuel, storedSellsFuel } from "./refuelPoints";
import { backToTravel, dockIfNeeded, hasPrices, readMarketHere, refuelShip, requireTarget, resolveWaitIfElapsed, tankIsFull, travelTo, withPhase } from "./taskFsm";

/**
 * The routine interpreter (meta#425): a routine is a flat list of named tasks, run one game action per tick.
 *
 * The vocabulary is borrowed from the CNCF Serverless Workflow DSL 1.x (`do`, `call`/`with`, `switch` with
 * `when`/`then`, the flow directives). This is not a conformant runtime: a task type outside `call` and `switch`
 * is refused at load.
 *
 * The position of a ship in its routine is `ShipTask.phase`: every `call` task is named after a phase of its kind,
 * and a `switch` task, decided in the tick that finished the action before it, is never stored.
 *
 * This module never imports a `<kind>Task` file (they import it), so the action bodies live here.
 */

/** `continue`, `end`, or the name of a task. */
type Directive = string;
type ActionName = keyof typeof ACTIONS;
type PlaceName = keyof typeof PLACES;
type ConditionName = keyof typeof CONDITIONS;

interface CallTask {
  call: ActionName;
  with: { place: PlaceName };
  then?: Directive;
}
interface SwitchTask {
  switch: Record<string, { when?: ConditionName; then: Directive }>[];
}
/** What a built-in routine is written as, so that a typo does not compile. `loadRoutine` checks it all again. */
export interface Routine {
  do: Record<string, CallTask | SwitchTask>[];
}

export type RoutineContext<K extends TaskKind> = K extends "contract"
  ? TaskContext & { contract: ContractRecord }
  : TaskContext;

/** An action either stays on its step (`finished: false`), finishes it, or has nothing to do (null). */
type Outcome = { result: TickResult; finished: boolean } | null;
type Action = (ctx: TaskContext, kind: TaskKind, place: string) => Promise<Outcome>;

const stay = (result: TickResult): Outcome => ({ result, finished: false });

/** The phase that flies a ship back to the market its read is for. */
const BACK_TO_MARKET: Record<TaskKind, TaskPhase> = {
  mining: "TRAVEL_TO_MARKET",
  contract: "CONTRACT_TRAVEL_TO_MARKET",
  scout: "SCOUT_TRAVEL",
};

const ACTIONS = {
  goTo: async (ctx, kind, place) => {
    const result = await travelTo(ctx, place, ctx.task.phase, kind, { exit: "required" });
    return result === null ? null : { result, finished: result.event === `${kind}_arrived` };
  },
  readMarket: async (ctx, kind, place) => {
    const { task, ship, clients } = ctx;
    const docking = await dockIfNeeded(ctx, kind);
    if (docking !== null) return stay(docking);
    const elsewhere = await backToTravel(ctx, place, BACK_TO_MARKET[kind], kind);
    if (elsewhere !== null) return stay(elsewhere);
    // Already docked at a marketplace: the cheapest possible moment to top up, where the stored row shows FUEL.
    // A failed stored read is no reason to wait, unlike in `refuelIfNeeded`: the read below decides (meta#394).
    const short = !tankIsFull(ship);
    if (short && (await storedSellsFuel(clients, ship.nav.waypointSymbol))) return stay(await refuelShip(ctx, kind));

    const data = await readMarketHere(ctx, place);
    // A first visit: only this read shows that FUEL is sold here, so top up before the ship leaves.
    const refuelled = short && ship.nav.waypointSymbol === place && sellsFuel(data) ? await refuelShip(ctx, kind) : undefined;
    // Only prices make a refresh (meta#460). No prices for a ship that is there: hold the market back.
    const seen = hasPrices(data)
      ? { marketsRefreshed: [place] }
      : ship.nav.waypointSymbol === place
        ? { marketsUnpriced: [place] }
        : {};
    return {
      finished: true,
      result: {
        task,
        event: `${kind}_market_refresh`,
        detail: {
          shipSymbol: task.shipSymbol,
          waypoint: place,
          tradeGoodsCount: data.tradeGoods?.length ?? 0,
          ...refuelled?.detail,
        },
        observations: { ...refuelled?.observations, ...seen },
      },
    };
  },
} satisfies Record<string, Action>;

const PLACES = {
  assignedMarket: (task: ShipTask, kind: TaskKind) => requireTarget(task.asteroidWaypoint, `${kind} target`),
};

const CONDITIONS = {
  cargoFull: ({ ship }: TaskContext) => ship.cargo.units >= ship.cargo.capacity,
};

/** One list per kind, checked by the compiler: the positions a routine of that kind can be in. */
const PHASES: {
  mining: Record<MiningPhase, true>;
  contract: Record<ContractPhase, true>;
  scout: Record<ScoutPhase, true>;
} = {
  mining: { TRAVEL_TO_ASTEROID: true, SURVEY: true, EXTRACT: true, TRAVEL_TO_MARKET: true, SELL: true },
  contract: {
    CONTRACT_TRAVEL_TO_MARKET: true,
    CONTRACT_PURCHASE: true,
    CONTRACT_TRAVEL_TO_DESTINATION: true,
    CONTRACT_DELIVER: true,
    CONTRACT_FULFILL: true,
  },
  scout: { SCOUT_TRAVEL: true, SCOUT_REFRESH: true },
};

/**
 * How many `switch` tasks one tick may pass after a finished action before the routine counts as spinning. Fixed,
 * not a knob. A spin after a game call would lose that call's result (nothing is saved), so built-in data must not
 * allow one.
 */
const MAX_PASSED_SWITCHES = 32;

interface CallStep {
  name: string;
  action: ActionName;
  place: PlaceName;
  then: Directive;
}
interface SwitchStep {
  name: string;
  cases: { when?: ConditionName; then: Directive }[];
}
type Step = CallStep | SwitchStep;

const RESERVED_NAMES = ["continue", "end", "exit"];

/**
 * Validates a routine and returns the advance function of its kind. Throws on a bad document, naming the task and
 * the bad word. The only way to run a routine, so none runs unchecked.
 */
export function loadRoutine<K extends TaskKind>(
  kind: K,
  document: unknown
): (ctx: RoutineContext<K>) => Promise<TickResult | null> {
  const steps = parse(kind, document);
  const positions = new Map(steps.map((step, index) => [step.name, index]));

  /** Where a finished action leads: the next `call` task, walking any `switch` on the way, or the end. */
  const follow = (ctx: TaskContext, from: number, first: Directive): { task: ShipTask; ended: boolean } => {
    let at = from;
    let directive = first;
    for (let passed = 0; ; passed++) {
      // `parse` has checked every name, so only `end` and `continue` are left to tell apart.
      at = directive === "end" ? steps.length : directive === "continue" ? at + 1 : (positions.get(directive) ?? at);
      const step = steps.at(at);
      if (step === undefined) return { task: idleTask(ctx.task), ended: true };
      if ("action" in step) return { task: withPhase(ctx.task, step.name as TaskPhase), ended: false };
      if (passed >= MAX_PASSED_SWITCHES) {
        throw new Error(`routine ${kind}: ${step.name}: passed ${String(MAX_PASSED_SWITCHES)} switches without an action`);
      }
      const taken = step.cases.find(({ when }) => when === undefined || CONDITIONS[when](ctx));
      directive = taken?.then ?? "continue";
    }
  };

  return async (ctx: TaskContext) => {
    const waiting = resolveWaitIfElapsed(ctx, kind);
    if (waiting !== undefined) return waiting;

    const at = positions.get(ctx.task.phase);
    const step = at === undefined ? undefined : steps[at];
    if (at === undefined || step === undefined || !("action" in step)) {
      throw new Error(`${kind} task cannot advance from phase ${ctx.task.phase}`);
    }
    // The place is resolved before the action runs, so a task without its target makes no game call.
    const outcome = await ACTIONS[step.action](ctx, kind, PLACES[step.place](ctx.task, kind));
    if (outcome === null) return null;
    if (!outcome.finished) return outcome.result;
    const next = follow({ ...ctx, task: outcome.result.task }, at, step.then);
    // The routine's end is the end of the work (meta#492).
    return { ...outcome.result, task: next.task, ...(next.ended ? { finished: true } : {}) };
  };
}

function parse(kind: TaskKind, document: unknown): Step[] {
  const fail = (task: string, problem: string): never => {
    throw new Error(`routine ${kind}: ${task}: ${problem}`);
  };
  const object = (task: string, value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : fail(task, `expected an object, got ${JSON.stringify(value)}`);
  const list = (task: string, value: unknown): unknown[] =>
    Array.isArray(value) ? (value as unknown[]) : fail(task, `expected a list, got ${JSON.stringify(value)}`);
  const onlyKeys = (task: string, value: Record<string, unknown>, keys: string[]) => {
    const unknownKey = Object.keys(value).find((key) => !keys.includes(key));
    if (unknownKey !== undefined) fail(task, `unknown key ${unknownKey}`);
  };
  /** `{ name: body }`, the shape of a task and of a switch case. */
  const named = (task: string, value: unknown): [string, Record<string, unknown>] => {
    const entries = Object.entries(object(task, value));
    if (entries.length !== 1) return fail(task, `expected one name, got ${String(entries.length)}`);
    const [entry] = entries;
    return [entry[0], object(entry[0], entry[1])];
  };
  const word = <T extends object>(task: string, what: string, list: T, value: unknown): keyof T & string =>
    typeof value === "string" && Object.hasOwn(list, value)
      ? (value as keyof T & string)
      : fail(task, `unknown ${what} ${String(value)}`);

  const top = object("document", document);
  onlyKeys("document", top, ["do"]);
  const tasks = list("do", top.do).map((entry) => named("do", entry));

  const names = new Set<string>();
  for (const [name] of tasks) {
    if (RESERVED_NAMES.includes(name)) fail(name, `reserved task name ${name}`);
    if (names.has(name)) fail(name, `duplicate task name ${name}`);
    names.add(name);
  }
  const directive = (task: string, value: unknown): Directive =>
    typeof value === "string" && (value === "continue" || value === "end" || names.has(value))
      ? value
      : fail(task, `unknown jump target ${String(value)}`);

  const steps = tasks.map(([name, body]): Step => {
    if ("call" in body) {
      onlyKeys(name, body, ["call", "with", "then"]);
      const action = word(name, "action", ACTIONS, body.call);
      const args = object(name, body.with);
      onlyKeys(name, args, ["place"]);
      const place = word(name, "place", PLACES, args.place);
      if (!Object.hasOwn(PHASES[kind], name)) fail(name, `not a phase of a ${kind} task`);
      return { name, action, place, then: body.then === undefined ? "continue" : directive(name, body.then) };
    }
    if ("switch" in body) {
      onlyKeys(name, body, ["switch"]);
      const cases = list(name, body.switch).map((entry) => {
        const [, rule] = named(name, entry);
        onlyKeys(name, rule, ["when", "then"]);
        const then = directive(name, rule.then);
        return rule.when === undefined ? { then } : { when: word(name, "condition", CONDITIONS, rule.when), then };
      });
      return { name, cases };
    }
    return fail(name, `unknown task type ${Object.keys(body).join(", ")}`);
  });

  // A stored row may name any phase of its kind, so each needs its step.
  const called = new Set(steps.filter((step) => "action" in step).map((step) => step.name));
  for (const phase of Object.keys(PHASES[kind])) {
    if (!called.has(phase)) fail(phase, "a phase with no call task");
  }
  return steps;
}
