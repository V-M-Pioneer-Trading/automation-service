import { allDelivered, buyOwed, contractBuyer, contractDestination, contractMarket, deliver, fulfil, noOtherGoods, sellOthers } from "./contractActions";
import type { ContractRecord } from "./contractRepo";
import { assignedField, bestMarket, extract, sellHold, survey, type Gathering, type MiningContext } from "./miningActions";
import { siphon } from "./siphonActions";
import { buyMaterial, constructionSeller, constructionSite, supplySite, type ConstructionGuard } from "./constructionActions";
import { buyTradeBatch, nothingBought, sellTradeBatch, tradeBuyMarket, tradeSellMarket } from "./tradeActions";
import type { ConstructionPhase, ContractPhase, MiningPhase, ScoutPhase, ShipTask, SiphonPhase, TaskKind, TaskPhase, TradePhase } from "./shipTaskRepo";
import { idleTask } from "./shipTaskRepo";
import type { PurchaseGuard, TaskContext, TickResult } from "./taskFsm";
import { sellsFuel, storedSellsFuel } from "./refuelPoints";
import { placeAt, readYard } from "./yardRead";
import { backToTravel, dockIfNeeded, hasPrices, isAt, PHASE_AFTER_WAIT, readMarketHere, refuelShip, requireTarget, resolveWaitIfElapsed, tankIsFull, travelTo, withPhase } from "./taskFsm";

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
 * This module never imports a `<kind>Task` file (they import it), so the action bodies live here and, for mining and
 * contract work, in `miningActions.ts` and `contractActions.ts` (construction: `constructionActions.ts`, trading:
 * `tradeActions.ts`).
 */

/** `continue`, `end`, or the name of a task. */
type Directive = string;
type ActionName = keyof typeof ACTIONS;
type PlaceName = keyof typeof PLACES;
type ConditionName = keyof typeof CONDITIONS;

interface CallTask {
  call: ActionName;
  with?: { place: PlaceName };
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
  ? TaskContext & PurchaseGuard & { contract: ContractRecord } & Partial<Pick<MiningContext, "sellModel">>
  : K extends Gathering
    ? MiningContext
    : K extends "construction"
      ? TaskContext & PurchaseGuard & { construction: ConstructionGuard }
      : K extends "trade"
        ? TaskContext & PurchaseGuard
        : TaskContext;

/**
 * Where a `goTo` flies, and what travel is told to plan for past it (`travelTo`). `leg` flies it in place of a plain
 * `travelTo`: the mining places, whose flight has rules of its own, or that have no waypoint yet. `there`: the ship
 * has arrived, where standing at the waypoint is not enough.
 */
export interface Place {
  waypoint: string | null;
  leg?: (arrivedPhase: TaskPhase) => Promise<TickResult | null>;
  there?: boolean;
  onward?: string[];
  needed?: string[];
  exit?: "required" | "preferred";
  refusedExit?: "required" | "preferred";
}

/**
 * An action either stays on its step (`finished: false`), finishes it, or has nothing to do (null). `uncounted`: a
 * routine that ends with this action does not report a finished cycle.
 */
export type Outcome = { result: TickResult; finished: boolean; uncounted?: true } | null;
/** The context as an action gets it: a word of one kind reads more of it, and load refuses it elsewhere. */
type ActionContext = TaskContext &
  PurchaseGuard & { contract?: ContractRecord; sellModel?: MiningContext["sellModel"]; construction?: ConstructionGuard };
type Run = (ctx: ActionContext, kind: TaskKind, place: Place | null) => Promise<Outcome>;
/** A word of the closed lists; `only` names the kinds whose routines may use it. */
interface Word {
  only?: readonly TaskKind[];
}

const stay = (result: TickResult): Outcome => ({ result, finished: false });

/** For an action that takes a place: load has checked that the step names one. */
const at = (place: Place | null): Place => requireTarget(place, "place");
const contractWord = <T>(body: (ctx: RoutineContext<"contract">) => T) => ({
  only: ["contract"] as const,
  of: (ctx: ActionContext): T => body(ctx as RoutineContext<"contract">),
});
const contractAction = (body: (ctx: RoutineContext<"contract">) => Promise<Outcome>) => ({
  only: ["contract"] as const,
  takesPlace: false,
  run: (ctx: ActionContext) => body(ctx as RoutineContext<"contract">),
});

const GATHERERS = ["mining", "siphon"] as const;
const gatheringPlace = (body: (ctx: MiningContext, kind: Gathering) => Place) => ({
  only: GATHERERS,
  of: (ctx: ActionContext, kind: TaskKind): Place => body(ctx as MiningContext, kind as Gathering),
});
const gatheringAction = (body: (ctx: MiningContext, kind: Gathering) => Promise<Outcome>, only: readonly Gathering[] = GATHERERS) => ({
  only,
  takesPlace: false,
  run: (ctx: ActionContext, kind: TaskKind) => body(ctx as MiningContext, kind as Gathering),
});

const constructionWord = <T>(body: (ctx: RoutineContext<"construction">) => T) => ({
  only: ["construction"] as const,
  of: (ctx: ActionContext): T => body(ctx as RoutineContext<"construction">),
});
const constructionAction = (body: (ctx: RoutineContext<"construction">) => Promise<Outcome>) => ({
  only: ["construction"] as const,
  takesPlace: false,
  run: (ctx: ActionContext) => body(ctx as RoutineContext<"construction">),
});

const tradeWord = <T>(body: (ctx: RoutineContext<"trade">) => T) => ({
  only: ["trade"] as const,
  of: (ctx: ActionContext): T => body(ctx),
});
const tradeAction = (body: (ctx: RoutineContext<"trade">) => Promise<Outcome>) => ({
  only: ["trade"] as const,
  takesPlace: false,
  run: (ctx: ActionContext) => body(ctx),
});

/** The phase that flies a ship back to the market its read is for. */
const BACK_TO_MARKET: Record<TaskKind, TaskPhase> = {
  mining: "TRAVEL_TO_MARKET",
  siphon: "SIPHON_TRAVEL_TO_MARKET",
  contract: "CONTRACT_TRAVEL_TO_MARKET",
  scout: "SCOUT_TRAVEL",
  construction: "CONSTRUCTION_TRAVEL_TO_MARKET",
  trade: "TRADE_TRAVEL_TO_BUY",
};

const goTo: Run = async (ctx, kind, place) => {
  const { waypoint, leg, there = isAt(ctx.ship, waypoint), ...options } = at(place);
  const arrived = ctx.task.phase;
  const result = await (leg ? leg(arrived) : travelTo(ctx, requireTarget(waypoint, "place"), arrived, kind, options));
  return result === null ? null : { result, finished: there };
};

const readMarket: Run = async (ctx, kind, target) => {
  const place = requireTarget(at(target).waypoint, "place");
  const { task, ship, clients } = ctx;
  const docking = await dockIfNeeded(ctx, kind);
  if (docking !== null) return stay(docking);
  const elsewhere = await backToTravel(ctx, place, BACK_TO_MARKET[kind], kind);
  if (elsewhere !== null) return stay(elsewhere);
  const here = await placeAt(clients, place);
  // meta#518: a yard without a market has nothing else to read.
  if (!here.market && ship.nav.waypointSymbol === place) {
    await readYard(clients, place);
    return { finished: true, result: { task, event: `${kind}_yard_read`, detail: { shipSymbol: task.shipSymbol, waypoint: place } } };
  }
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
  if (here.yard && ship.nav.waypointSymbol === place) await readYard(clients, place);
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
};

const ACTIONS = {
  goTo: { takesPlace: true, run: goTo },
  readMarket: { takesPlace: true, run: readMarket },
  survey: gatheringAction(survey, ["mining"]),
  extract: gatheringAction(extract, ["mining"]),
  siphon: gatheringAction(siphon, ["siphon"]),
  sellHold: gatheringAction(sellHold),
  sellOthers: contractAction(sellOthers),
  buyOwed: contractAction(buyOwed),
  deliver: contractAction(deliver),
  fulfil: contractAction(fulfil),
  buyMaterial: constructionAction(buyMaterial),
  supplySite: constructionAction(supplySite),
  buyTradeBatch: tradeAction(buyTradeBatch),
  sellTradeBatch: tradeAction(sellTradeBatch),
} satisfies Record<string, Word & { takesPlace: boolean; run: Run }>;

const PLACES = {
  assignedMarket: {
    only: ["scout"],
    of: (ctx: ActionContext, kind: TaskKind): Place => ({
      waypoint: requireTarget(ctx.task.asteroidWaypoint, `${kind} target`),
      exit: "required",
    }),
  },
  assignedField: gatheringPlace(assignedField),
  bestMarket: gatheringPlace(bestMarket),
  contractBuyer: contractWord(contractBuyer),
  contractMarket: contractWord(contractMarket),
  contractDestination: contractWord(contractDestination),
  constructionSeller: constructionWord(constructionSeller),
  constructionSite: constructionWord(constructionSite),
  tradeBuyMarket: tradeWord(tradeBuyMarket),
  tradeSellMarket: tradeWord(tradeSellMarket),
} satisfies Record<string, Word & { of: (ctx: ActionContext, kind: TaskKind) => Place }>;

const CONDITIONS = {
  cargoFull: { of: ({ ship }: ActionContext) => ship.cargo.units >= ship.cargo.capacity },
  holdEmpty: { of: ({ ship }: ActionContext) => ship.cargo.inventory.length === 0 },
  noOtherGoods: contractWord(noOtherGoods),
  contractDelivered: contractWord(({ task, contract }) => allDelivered(task.unitsDelivered, contract)),
  nothingBought: tradeWord(nothingBought),
} satisfies Record<string, Word & { of: (ctx: ActionContext) => boolean }>;

/** One list per kind, checked by the compiler: the positions a routine of that kind can be in. */
const PHASES: {
  mining: Record<MiningPhase, true>;
  siphon: Record<SiphonPhase, true>;
  contract: Record<ContractPhase, true>;
  scout: Record<ScoutPhase, true>;
  construction: Record<ConstructionPhase, true>;
  trade: Record<TradePhase, true>;
} = {
  mining: { TRAVEL_TO_ASTEROID: true, SURVEY: true, EXTRACT: true, TRAVEL_TO_MARKET: true, SELL: true },
  siphon: { SIPHON_TRAVEL: true, SIPHON_EXTRACT: true, SIPHON_TRAVEL_TO_MARKET: true, SIPHON_SELL: true },
  contract: {
    CONTRACT_TRAVEL_TO_SELL: true,
    CONTRACT_SELL: true,
    CONTRACT_TRAVEL_TO_MARKET: true,
    CONTRACT_PURCHASE: true,
    CONTRACT_TRAVEL_TO_DESTINATION: true,
    CONTRACT_DELIVER: true,
    CONTRACT_FULFILL: true,
  },
  scout: { SCOUT_TRAVEL: true, SCOUT_REFRESH: true },
  construction: {
    CONSTRUCTION_TRAVEL_TO_MARKET: true,
    CONSTRUCTION_BUY: true,
    CONSTRUCTION_TRAVEL_TO_SITE: true,
    CONSTRUCTION_SUPPLY: true,
  },
  trade: { TRADE_TRAVEL_TO_BUY: true, TRADE_BUY: true, TRADE_TRAVEL_TO_SELL: true, TRADE_SELL: true },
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
  place: PlaceName | null;
  /** The position it goes on to; one past the last is the end. */
  then: number;
}
interface SwitchStep {
  name: string;
  cases: { when?: ConditionName; then: number }[];
}
type Step = CallStep | SwitchStep;

const RESERVED_NAMES = ["continue", "end", "exit"];

/** What `loadRoutine` has loaded, by kind. The public read answers from it (meta#628), so nothing describes a routine twice. */
const loaded = new Map<TaskKind, Step[]>();

/** One step of a loaded routine, as it is read from outside. `then` is the name of a step, or `end`: the cycle is over. */
export interface RoutineActionStep {
  /** The phase name: what a ship's task shows as its `phase`. */
  name: string;
  action: string;
  place: string | null;
  then: string;
}

/** A decision, taken right after the action before it. The first case that holds wins; `condition: null` always holds. */
export interface RoutineDecisionStep {
  name: string;
  cases: { condition: string | null; then: string }[];
}

export interface LoadedRoutine {
  /** The kind of work, as a ship's task names it. */
  kind: string;
  /** In the order they are run. */
  steps: (RoutineActionStep | RoutineDecisionStep)[];
}

/** Every routine the service has loaded, as it runs it, in the order of `PHASES`. */
export function loadedRoutines(): LoadedRoutine[] {
  return (Object.keys(PHASES) as TaskKind[]).flatMap((kind) => {
    const steps = loaded.get(kind);
    if (steps === undefined) return [];
    const target = (position: number) => steps.at(position)?.name ?? "end";
    return [
      {
        kind,
        steps: steps.map((step) =>
          "action" in step
            ? { name: step.name, action: step.action, place: step.place, then: target(step.then) }
            : { name: step.name, cases: step.cases.map(({ when, then }) => ({ condition: when ?? null, then: target(then) })) }
        ),
      },
    ];
  });
}

/**
 * The one kind whose `goTo` load does not hold to `PHASE_AFTER_WAIT` (meta#447): the spin guard's test reaches its
 * loop through a scout's flight. Every other kind, and any later one, is held to it.
 */
const FLIGHT_UNCHECKED: TaskKind = "scout";

/**
 * Validates a routine and returns the advance function of its kind. Throws on a bad document, naming the task and
 * the bad word. The only way to run a routine, so none runs unchecked.
 */
export function loadRoutine<K extends TaskKind>(
  kind: K,
  document: unknown
): (ctx: RoutineContext<K>) => Promise<TickResult | null> {
  const steps = parse(kind, document);
  loaded.set(kind, steps);
  const positions = new Map(steps.map((step, index) => [step.name, index]));

  /** Where a finished action leads: the next `call` task, walking any `switch` on the way, or the end. */
  const follow = (ctx: ActionContext, first: number): { task: ShipTask; ended: boolean } => {
    let next = first;
    for (let passed = 0; ; passed++) {
      const step = steps.at(next);
      // The end of a cycle keeps a member of its site (meta#589); every other way to idle drops it.
      const site = ctx.task.constructionSite;
      if (step === undefined) return { task: { ...idleTask(ctx.task), ...(site == null ? {} : { constructionSite: site }) }, ended: true };
      if ("action" in step) return { task: withPhase(ctx.task, step.name as TaskPhase), ended: false };
      if (passed >= MAX_PASSED_SWITCHES) {
        throw new Error(`routine ${kind}: ${step.name}: passed ${String(MAX_PASSED_SWITCHES)} switches without an action`);
      }
      const taken = step.cases.find(({ when }) => when === undefined || CONDITIONS[when].of(ctx));
      next = taken?.then ?? next + 1;
    }
  };

  return async (ctx: ActionContext) => {
    const waiting = resolveWaitIfElapsed(ctx, kind);
    if (waiting !== undefined) return waiting;

    const position = positions.get(ctx.task.phase);
    const step = position === undefined ? undefined : steps[position];
    if (step === undefined || !("action" in step)) {
      throw new Error(`${kind} task cannot advance from phase ${ctx.task.phase}`);
    }
    // The place is resolved before the action runs, so a task without its target makes no game call.
    const place = step.place === null ? null : PLACES[step.place].of(ctx, kind);
    const outcome = await ACTIONS[step.action].run(ctx, kind, place);
    if (outcome === null) return null;
    if (!outcome.finished) return outcome.result;
    const next = follow({ ...ctx, task: outcome.result.task }, step.then);
    // The routine's end is the end of the work (meta#492).
    const finished = next.ended && outcome.uncounted !== true ? { finished: true } : {};
    return { ...outcome.result, task: next.task, ...finished };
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
  /** A word of a closed list, and one this kind's routine may use. */
  const word = <T extends object>(task: string, what: string, words: T, value: unknown): keyof T & string => {
    if (typeof value !== "string" || !Object.hasOwn(words, value)) return fail(task, `unknown ${what} ${String(value)}`);
    const { only } = (words as Record<string, Word>)[value];
    if (only !== undefined && !only.includes(kind)) fail(task, `${what} ${value} is only for a ${only.join(" or ")} routine`);
    return value as keyof T & string;
  };

  const top = object("document", document);
  onlyKeys("document", top, ["do"]);
  const tasks = list("do", top.do).map((entry) => named("do", entry));

  const names = new Set<string>();
  for (const [name] of tasks) {
    if (RESERVED_NAMES.includes(name)) fail(name, `reserved task name ${name}`);
    if (names.has(name)) fail(name, `duplicate task name ${name}`);
    names.add(name);
  }
  const positions = new Map(tasks.map(([name], index) => [name, index]));
  /** The position a flow directive of the task at `from` leads to. */
  const directive = (task: string, from: number, value: unknown): number => {
    if (value === "continue") return from + 1;
    if (value === "end") return tasks.length;
    const target = typeof value === "string" ? positions.get(value) : undefined;
    return target ?? fail(task, `unknown jump target ${String(value)}`);
  };

  const steps = tasks.map(([name, body], index): Step => {
    if ("call" in body) {
      const action = word(name, "action", ACTIONS, body.call);
      const { takesPlace } = ACTIONS[action];
      onlyKeys(name, body, takesPlace ? ["call", "with", "then"] : ["call", "then"]);
      let place: PlaceName | null = null;
      if (takesPlace) {
        const args = object(name, body.with);
        onlyKeys(name, args, ["place"]);
        place = word(name, "place", PLACES, args.place);
      }
      if (!Object.hasOwn(PHASES[kind], name)) fail(name, `not a phase of a ${kind} task`);
      return { name, action, place, then: directive(name, index, body.then ?? "continue") };
    }
    if ("switch" in body) {
      onlyKeys(name, body, ["switch"]);
      const cases = list(name, body.switch).map((entry) => {
        const [, rule] = named(name, entry);
        onlyKeys(name, rule, ["when", "then"]);
        const then = directive(name, index, rule.then);
        return rule.when === undefined ? { then } : { when: word(name, "condition", CONDITIONS, rule.when), then };
      });
      // With no case that holds, the next step runs: said as a case, so that a reader need not know it.
      if (cases.every((rule) => "when" in rule)) cases.push({ then: index + 1 });
      return { name, cases };
    }
    return fail(name, `unknown task type ${Object.keys(body).join(", ")}`);
  });

  // A stored row may name any phase of its kind, so each needs its step.
  const called = new Set(steps.filter((step) => "action" in step).map((step) => step.name));
  for (const phase of Object.keys(PHASES[kind])) {
    if (!called.has(phase)) fail(phase, "a phase with no call task");
  }
  // After a flight `PHASE_AFTER_WAIT` picks the phase, not the routine: the step after a `goTo` must be that one.
  for (const step of kind === FLIGHT_UNCHECKED ? [] : steps) {
    if (!("action" in step) || step.action !== "goTo") continue;
    const after = PHASE_AFTER_WAIT[step.name as TaskPhase];
    const next = steps.at(step.then);
    if (next === undefined || !("action" in next) || next.name !== after) {
      fail(step.name, `a goTo must lead to ${after ?? "a phase that follows a flight"}`);
    }
  }
  return steps;
}
