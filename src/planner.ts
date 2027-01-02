import type { ContractRecord, ContractRepo } from "./contractRepo";
import { logFailure } from "./failureDetail";
import { deliverableRows } from "./goneContract";
import { UpstreamCallError, type Contract, type GameReads, type MarketData, type ShipSnapshot, type TradeOpportunity, type WaypointSummary } from "./gameClients";
import type { KnobRepo, KnobValues } from "./knobs";
import type { MarketIntel, MarketIntelRepo } from "./marketIntelRepo";
import type { ObservationRepo, ScoringModel } from "./observations";
import { priorsFromKnobs } from "./observations";
import type { NoRoute, RouteResult, RouteWaypoint } from "./routeCost";
import { arrivesInTime, contractResult, fuelBurnt, isHalfBought, judgeMarkets, restFigures, secondsToDeliver } from "./contractFigures";
import { exitInReach, fuelAwareRoute, hopFuel, legFuel, routeOut, straightRoute, toRouteWaypoints } from "./routeCost";
import { breachesReserveFloor, contractBreachesReserveFloor, contractHold, cycleHours, floorCredits, contractScore, isViableCandidate, miningScore, roundTrips, scoutScore, tripsFor } from "./scoring";
import { purchasesNeeded, tradeVolumeOf } from "./tradeBatch";
import { tradeCandidate, tradePair, type TradeFigures } from "./tradeCandidate";
import type { MiningDecisionRecord, PlannerCandidate } from "./plannerDecision";
import { decisionDetail } from "./plannerDecision";
import { miningSites, type SellLeg } from "./miningSites";
import { lookup } from "./lookup";
import { isMarketplace, storedRefuelPoints } from "./refuelPoints";
import { cannotDo } from "./shipCapability";
import { claimedMarkets } from "./scoutTask";
import type { ShipTask, ShipTaskRepo, TaskKind } from "./shipTaskRepo";
import { isIdle } from "./shipTaskRepo";
import { fliesStops, tripOutOf } from "./taskFsm";

/**
 * Decides what a ship should do next.
 *
 * Three kinds of work compete — mine a field, run a contract, refresh a
 * market's prices — and they are compared in one currency: expected credits per
 * hour. Highest wins. The arithmetic lives in scoring.ts; this file's job is to
 * gather the inputs, apply the safety rules, and record why it chose what it
 * chose.
 *
 * The inputs that matter are **measured, not assumed**. What a mining cycle at
 * a given field is worth comes from cycles actually completed there
 * (observations.ts); ship speed comes from flights actually timed. That is what
 * makes one asteroid field score differently from another. Before those
 * measurements exist the model falls back to the `*Prior` knobs, and the
 * planner degrades gracefully to preferring whatever is closest.
 *
 * Work that would earn nothing is never assigned: a task kind switched off by
 * its weight, or a contract that can only lose money, scores at or below zero
 * and loses to idling — so `mine.taskWeight = 0` really does disable mining
 * rather than merely demoting it.
 */


// A candidate is part of the decision record before it is part of the planner:
// it is what a replay re-scores. Defined there so the record module depends on
// nothing, and re-exported here because this is where callers look for it.
export type { PlannerCandidate };

export interface ContractEvaluation {
  /**
   * Set for a ship that does not fly CRUISE (meta#545): the best market it can fly the whole contract from in its own
   * mode, what it would earn so, and that market's CRUISE baseline to record; null when it can fly it from none.
   */
  ownMode?: { expectedProfit: number; evaluation: ContractEvaluation } | null;
  /** Null if no market in the system sells the required good, or no route reaches the destination. */
  procurementMarket: string | null;
  expectedProfit: number;
  cycleHours: number;
  /** Route length behind `cycleHours`, kept so it can be re-timed under a later model. */
  travelDistance: number;
  detail: Record<string, unknown>;
}

/** The winning target for a ship that needs one. */
export type TargetAssignment =
  | { kind: "mine"; asteroidWaypoint: string; detail: Record<string, unknown> }
  | { kind: "contract"; contract: ContractRecord; detail: Record<string, unknown> }
  | { kind: "scout"; scoutWaypoint: string; detail: Record<string, unknown> }
  | { kind: "none"; detail: Record<string, unknown> };

/** One kind of work a ship could do now, as an evaluation reports it (meta#192). Credits per hour is the planner's own currency: weighted by the kind's task weight. */
export interface EvaluationOption {
  kind: TaskKind;
  /** The field, the contract id or the market the planner would send the ship to. */
  target: string;
  creditsPerHour: number;
  /** How far below the best option this one scores, in percent with one decimal; 0 for the best. */
  differencePercent: number;
}

/** An option of a kind switched off by a weight of 0 (meta#484): an operator may still confirm it. */
export interface EvaluationOffOption {
  kind: TaskKind;
  /** The field or the contract id. */
  target: string;
  /** Scored as at weight 1. */
  creditsPerHour: number;
}

/** What the planner would assign to the ship now (meta#484), in the words of an option. */
export interface EvaluationProposal {
  kind: TaskKind;
  target: string;
  /** Set for construction (meta#589): what the cycle brings. */
  construction?: ConstructionOrderView;
}

export interface ConstructionOrderView {
  tradeSymbol: string;
  /** Where it is bought; null with nothing to buy and no seller known. */
  market: string | null;
  /** Units the cycle means to bring, those aboard included. */
  units: number;
  /** At the seller's stored price; 0 where the units are aboard. */
  estimatedCost: number;
}

/** What the ship is doing now, scored the way the planner scores that target from where the ship is. */
export interface EvaluationCurrent {
  kind: TaskKind;
  target: string;
  /** Null when the target cannot be scored from here (an unreachable field, a contract with nowhere to buy the good). */
  creditsPerHour: number | null;
}

/** The best contract nobody works yet: its score, and whether an operator accepted it by hand (it then wins whatever the score is). */
interface ScoredContract {
  record: ContractRecord;
  score: number;
  /** The expected profit and route distance for this ship (meta#321), not the discoverer's frozen ones. */
  expectedProfit: number;
  travelDistance: number;
  operatorAccepted: boolean;
}

/** A hand-accepted contract beats any other; several of them go by expected profit, then id. Otherwise the higher score, the earlier id on a tie. */
const beatsContract = (a: ScoredContract, b: ScoredContract): boolean => {
  if (a.operatorAccepted !== b.operatorAccepted) return a.operatorAccepted;
  if (a.operatorAccepted) {
    return a.expectedProfit !== b.expectedProfit
      ? a.expectedProfit > b.expectedProfit
      : a.record.contractId < b.record.contractId;
  }
  return a.score > b.score;
};

/** Every kind's best target for one ship, before a pin or a capability masks any. */
interface ScoredKinds {
  mining: MiningScoring;
  contract: ScoredContract | null;
  scout: { waypoint: string; score: number; elapsedHours: number } | null;
}

/**
 * A pin (meta#192) masks the other kinds before anything is compared, so the tie rules are the ones every unpinned
 * decision uses. Pinned with nothing viable of that kind is nothing, never another kind. A kind the stored ship cannot
 * do (meta#198, `cannotDo`) is masked the same way, pinned or not: a probe pinned to mining gets "none".
 */
const mayDo = (ship: ShipSnapshot, pin: TaskKind | null, kind: TaskKind): boolean => (pin === null || pin === kind) && cannotDo(ship, kind) === null;

/** The work a ship that does not exist yet would do, as a proposal shows it (meta#518). */
export interface ProposedWork {
  kind: TaskKind;
  /** The field or the contract id. */
  target: string;
  from: string | null;
  to: string | null;
  good: string | null;
  /** Whether the figure rests on something the fleet has measured. */
  basis: "measured" | "assumed";
  /** The most this work brings altogether; null where it goes on. */
  paysAtMost: number | null;
}

export interface NewShipWork extends ProposedWork {
  /** In real credits: the score without the kind's task weight, which steers the planner and pays nothing. */
  creditsPerHour: number;
}

type Choice = NonNullable<ReturnType<typeof chooseTarget>>;

/**
 * What a ship to be bought could earn with each kind of work (meta#518), one entry per kind, so that a new kind does not
 * compile without one. A kind the autopilot does not start must not propose a ship, which would stand idle: **the change
 * that starts a kind gives it its function here**, and scores it in `scoreKinds` and `chooseTarget`.
 */
export const EARNS: Record<TaskKind, ((choice: Choice, context: DecisionContext) => NewShipWork | null) | "earns-nothing" | "not-started"> = {
  mining: (choice, { knobs, model }) => {
    if (choice.kind !== "mine") return null;
    const { waypoint, score, creditsPerCycleSource } = choice.mine;
    return {
      kind: "mining",
      target: waypoint,
      from: waypoint,
      // The buyer is picked on the cargo, when the hold is full.
      to: null,
      good: null,
      creditsPerHour: score / knobs["mine.taskWeight"],
      basis: basisOf(creditsPerCycleSource === "prior" ? "prior" : "measured", model.provenance.speed, model.provenance.overhead),
      paysAtMost: null,
    };
  },
  contract: (choice, { knobs, model }) => {
    if (choice.kind !== "contract") return null;
    const { record, score, expectedProfit } = choice.contract;
    // An advance paid on accepting is in the balance: the new ship earns none of it. A rest figure leaves it out already.
    const advance = record.restUnits === undefined ? record.totalPayment - (record.onFulfilled ?? record.totalPayment) : 0;
    return {
      kind: "contract",
      target: record.contractId,
      from: record.procurementMarket,
      to: record.destinationWaypoint,
      good: record.tradeSymbol,
      creditsPerHour: (score / knobs["contract.taskWeight"]) * ((expectedProfit - advance) / expectedProfit),
      basis: basisOf(model.provenance.speed, model.provenance.transactOverhead, model.provenance.fuel),
      // What is still to come: the advance is already in the balance.
      paysAtMost: record.restUnits === undefined ? (record.onFulfilled ?? record.totalPayment) : expectedProfit,
    };
  },
  scout: "earns-nothing",
  // meta#589: a site takes material and pays nothing.
  construction: "earns-nothing",
  // meta#515: nothing starts it.
  siphon: "not-started",
  // meta#483: nothing starts it, though Shadow logs the trade it would make (`bestTrade`). **The change that starts
  // trading** scores it in `scoreKinds` and `chooseTarget` and gives it its function here: `tradeCandidate` over the
  // system's opportunities for the ship offered, `from` and `to` the two markets, `good`, credits per hour unweighted,
  // `paysAtMost` null.
  trade: "not-started",
};

/** An opportunity with what one ship would get out of it. */
export type BestTrade = TradeOpportunity & TradeFigures & { creditsPerHour: number };

/** "assumed" as soon as one figure of a score is still a knob's prior. */
const basisOf = (...figures: (string | undefined)[]): "measured" | "assumed" => (figures.includes("prior") ? "assumed" : "measured");

/**
 * The model as a ship with less hold than the fleet's biggest miner, or a slower engine than its fastest ship, would get
 * it (meta#518). The mining score knows neither, so a better ship is not credited: the factors only lower.
 */
function modelFor(model: ScoringModel, ship: ShipSnapshot, fleet: readonly ShipSnapshot[]): ScoringModel {
  const miners = fleet.filter((s) => s.cargo.capacity > 0 && cannotDo(s, "mining") === null);
  const below = (own: number | undefined, best: number[]): number => (best.length === 0 || own === undefined ? 1 : Math.min(1, own / Math.max(...best)));
  const hold = below(ship.cargo.capacity, miners.map((s) => s.cargo.capacity));
  const speed = below(ship.engine?.speed, fleet.flatMap((s) => (s.engine?.speed === undefined ? [] : [s.engine.speed])));
  return {
    ...model,
    speedUnitsPerHour: model.speedUnitsPerHour * speed,
    fleetCreditsPerCycle: model.fleetCreditsPerCycle * hold,
    creditsPerCycleByWaypoint: Object.fromEntries(Object.entries(model.creditsPerCycleByWaypoint).map(([at, credits]) => [at, credits * hold])),
  };
}

/** The targets other ships hold: no new ship is counted on for them. */
export interface HeldTargets {
  fields: Set<string>;
  contracts: Set<string>;
}

/** The choice between the kinds, one rule for `assignTarget` and an evaluation's proposal (meta#484). Null: nothing. */
function chooseTarget(scored: ScoredKinds, ship: ShipSnapshot, pin: TaskKind | null) {
  const field = mayDo(ship, pin, "mining") ? scored.mining.chosen : null;
  const contract = mayDo(ship, pin, "contract") ? scored.contract : null;
  const scout = mayDo(ship, pin, "scout") ? scored.scout : null;

  const scores = {
    mine: field?.score ?? -Infinity,
    contract: contract?.score ?? -Infinity,
    scout: scout?.score ?? -Infinity,
  };
  // A contract an operator accepted by hand (meta#193) wins over mining and scouting whatever its score; the pin
  // above and the reserve floor in `scoreContracts` already had their say.
  if (contract !== null && (contract.operatorAccepted || (scores.contract > scores.mine && scores.contract > scores.scout))) {
    return { kind: "contract" as const, target: contract.record.contractId, contract };
  }
  // Ties go to scouting over contracts: it spends no credits up front, so an
  // equally-scoring scout is the strictly safer bet.
  if (scout !== null && scores.scout > scores.mine && scores.scout >= scores.contract) {
    return { kind: "scout" as const, target: scout.waypoint, scout };
  }
  return field === null ? null : { kind: "mine" as const, target: field.waypoint, mine: field };
}

const round = (value: number, decimals: number): number => Math.round(value * 10 ** decimals) / 10 ** decimals;

/**
 * The one place the planner's assignment kinds meet the stored task kinds
 * (`ship_task.task_kind`, and so the kind an operator pins a ship to, meta#192): they differ in one word.
 */
export const taskKindOf = (kind: "mine" | "contract" | "scout"): TaskKind => (kind === "mine" ? "mining" : kind);

/**
 * Everything a decision depends on, fetched once. Every task kind is scored
 * against exactly the same snapshot of the world, which is what makes the
 * comparison between them mean anything.
 */
export interface DecisionContext {
  systemSymbol: string;
  waypoints: WaypointSummary[];
  marketplaces: WaypointSummary[];
  routeWaypoints: RouteWaypoint[];
  /** The waypoints that sell FUEL (meta#394, refuelPoints.ts). */
  refuelPoints: ReadonlySet<string>;
  /** The asteroids and the way from each to a buyer (meta#532). */
  sites: ReadonlyMap<string, SellLeg>;
  /** The stored market rows, which a put-off contract is judged on (meta#607). */
  rows: ReadonlyMap<string, MarketData>;
  credits: number;
  /** Money already committed to assigned contracts that have not bought yet (meta#198); the floor is judged on `credits` minus this. */
  committedCredits: number;
  knobs: KnobValues;
  model: ScoringModel;
  /** Set for a ship not yet bought (meta#518): mining fuel is not held against the floor. */
  fuelAboard?: boolean;
}

/**
 * What one walk of the fleet reads once and every decision of that walk shares (meta#198): the balance, knobs and
 * calibration, and each system's waypoints and refuel points, fetched on first use. The committed spend is not shared: a claim made
 * earlier in the walk must count for the next decision, so `assignTarget` reads it per decision.
 */
export interface PlannerWalk {
  shared: SharedContext;
  systems: Map<string, Promise<SystemMap>>;
}

/** What a decision reads about one system. */
export interface SystemMap {
  waypoints: WaypointSummary[];
  refuelPoints: ReadonlySet<string>;
  unreadMarkets: ReadonlySet<string>;
  /** The stored market rows the system was read with. */
  rows: ReadonlyMap<string, MarketData>;
  /** Worked out once per system, not per ship (meta#532). */
  sites: ReadonlyMap<string, SellLeg>;
}

/** The part of a {@link DecisionContext} that is the same in every system. */
export interface SharedContext {
  credits: number;
  committedCredits: number;
  knobs: KnobValues;
  model: ScoringModel;
}

export const contextOf = (
  systemSymbol: string,
  { waypoints, refuelPoints, unreadMarkets, rows, sites }: SystemMap,
  shared: SharedContext
): DecisionContext => ({
  systemSymbol,
  waypoints,
  marketplaces: waypoints.filter(isMarketplace),
  routeWaypoints: toRouteWaypoints(waypoints, refuelPoints, unreadMarkets),
  refuelPoints,
  sites,
  rows,
  ...shared,
});

/** The subset of the calibrated model a decision is logged with, so a replay can reproduce the beliefs it ran on. */
const modelSummary = (model: ScoringModel) => ({
  speedUnitsPerHour: model.speedUnitsPerHour,
  overheadHours: model.overheadHours,
  transactOverheadHours: model.transactOverheadHours,
  fuelCreditsPerUnitDistance: model.fuelCreditsPerUnitDistance,
  fleetCreditsPerCycle: model.fleetCreditsPerCycle,
  provenance: model.provenance,
});

/** A candidate that was scored: every figure is there. */
type ScoredCandidate = Required<Omit<PlannerCandidate, "reason" | "returnDistance">> & Pick<PlannerCandidate, "returnDistance">;

/** The way to `to` for this ship, one it can leave again (meta#456) in its own flight mode (meta#545). */
function flightTo(ship: ShipSnapshot, context: DecisionContext, to: string): RouteResult | NoRoute {
  const { waypointSymbol: from } = ship.nav;
  const { current, capacity } = ship.fuel;
  if (capacity === 0) return fuelAwareRoute(context.routeWaypoints, from, to, current, capacity) ?? "unreachable";
  const { flightMode } = ship.nav;
  if (!fliesStops(ship)) {
    // meta#490: no stops outside CRUISE, so one flight's worth.
    const route = straightRoute(flightMode, context.routeWaypoints, from, to, current, capacity);
    if (route === null) return "unreachable";
    return exitInReach(context.routeWaypoints, to, route.fuelLeft, flightMode) ? route : "no-way-out";
  }
  const out = routeOut(context.routeWaypoints, from, to, current, capacity);
  return typeof out === "string" ? out : out.route;
}

/** Does this ship stand where it cannot get away (meta#456)? Then nothing is offered to it, and it spends nothing. */
const isStuck = (ship: ShipSnapshot, routeWaypoints: RouteWaypoint[]): boolean =>
  ship.fuel.capacity !== 0 && !exitInReach(routeWaypoints, ship.nav.waypointSymbol, ship.fuel.current, ship.nav.flightMode);

const placeOf = (ship: ShipSnapshot): string => `${ship.nav.waypointSymbol} ${String(ship.fuel.current)} ${ship.nav.flightMode ?? "CRUISE"}`;

interface MiningScoring {
  chosen: ScoredCandidate | null;
  detail: MiningDecisionRecord;
}

/** The most fuel a ship could have left on reaching `market` without refuelling there; see `evaluateContract`. */
function bestFuelAt(market: string, tank: number, ship: ShipSnapshot, context: DecisionContext): number {
  const to = context.routeWaypoints.find((w) => w.symbol === market);
  if (to === undefined) return 0;
  if (to.hasFuelStation) return tank;
  const starts = context.routeWaypoints.filter((w) => w.hasFuelStation || w.symbol === ship.nav.waypointSymbol);
  // Charged as the route charges it; a ship already there flies nothing. From where the ship is and cannot refuel it
  // starts with what is aboard (meta#456), from a refuel point with a full tank.
  return Math.max(
    ...starts.map(
      (w) => (w.hasFuelStation ? tank : ship.fuel.current) - (w.symbol === market ? 0 : hopFuel(Math.hypot(w.x - to.x, w.y - to.y)))
    )
  );
}

/** How long a market that answered a docked ship without prices is no scout target (meta#460). Fixed, not a knob. */
const UNPRICED_HOLD_MS = 3_600_000;

/** How long a target abandoned on refusals is not offered to that ship again (meta#457). Fixed, not a knob. */
const REFUSED_HOLD_MS = 3_600_000;

/** How many viable asteroids are routed for a choice, and how many routed ones are recorded (meta#532). Fixed, not a knob. */
const MINING_CANDIDATES = 10;

/** What a cycle at an asteroid earns, and whether that is measured or assumed. */
function cycleWorth(model: ScoringModel, asteroid: string): Required<Pick<PlannerCandidate, "creditsPerCycle" | "creditsPerCycleSource">> {
  const measuredHere = lookup(model.creditsPerCycleByWaypoint, asteroid);
  if (measuredHere !== undefined) return { creditsPerCycle: measuredHere, creditsPerCycleSource: "measured-here" };
  return { creditsPerCycle: model.fleetCreditsPerCycle, creditsPerCycleSource: model.provenance.creditsPerCycle === "measured" ? "fleet-average" : "prior" };
}

/** A cycle's score: out by `distance`, on to the buyer, or back the same way where no buyer's place is known. */
function cycleScore({ model, knobs, sites }: DecisionContext, asteroid: string, distance: number) {
  const leg = sites.get(asteroid);
  return miningScore({
    roundTripDistance: distance + (typeof leg === "number" ? leg : distance),
    creditsPerCycle: cycleWorth(model, asteroid).creditsPerCycle,
    taskWeight: knobs["mine.taskWeight"],
    speedUnitsPerHour: model.speedUnitsPerHour,
    overheadHours: model.overheadHours,
  });
}

const isViableMining = (c: PlannerCandidate): c is ScoredCandidate =>
  isViableCandidate({ reachable: c.reachable, breachesReserveFloor: c.breachesReserveFloor ?? true, score: c.score ?? 0 });

/** The contract's good aboard. */
const heldOf = (ship: ShipSnapshot, record: ContractRecord): number =>
  ship.cargo.inventory.find((i) => i.symbol === record.tradeSymbol)?.units ?? 0;

/** One asteroid for one ship, with no viability rule applied. */
function miningCandidate(ship: ShipSnapshot, context: DecisionContext, asteroid: string): PlannerCandidate {
  const { model, knobs, sites } = context;
  const leg = sites.get(asteroid);
  if (leg === "no-buyer") return { waypoint: asteroid, reachable: false, reason: leg };
  // fuel.current bounds the first leg: a fresh assignment can land on a
  // ship that isn't at full tank. fuel.capacity bounds every leg after a
  // refuelling stop.
  const route = flightTo(ship, context, asteroid);
  if (typeof route === "string") {
    return { waypoint: asteroid, reachable: false, ...(route === "no-way-out" ? { reason: route } : {}) };
  }

  const { cycleHours: hours, score } = cycleScore(context, asteroid, route.distance);
  // Fuel actually burnt, not distance: a fuel-free ship (meta#198) flies the whole cycle for nothing.
  let back = route.fuelUsed;
  if (typeof leg === "number") back = ship.fuel.capacity === 0 ? 0 : legFuel(ship.nav.flightMode, leg);
  const estimatedFuelCost = (route.fuelUsed + back) * model.fuelCreditsPerUnitDistance;
  return {
    waypoint: asteroid,
    reachable: true,
    distance: route.distance,
    ...(typeof leg === "number" ? { returnDistance: leg } : {}),
    cycleHours: hours,
    estimatedFuelCost,
    ...cycleWorth(model, asteroid),
    score,
    breachesReserveFloor:
      context.fuelAboard !== true &&
      breachesReserveFloor({ currentCredits: floorCredits(context), estimatedCost: estimatedFuelCost, reserveFloor: knobs["credit.reserveFloor"] }),
  };
}

const holdKey = (shipSymbol: string, target: string): string => `${shipSymbol}\n${target}`;
const goodsAboard = (ship: ShipSnapshot): string => ship.cargo.inventory.map((i) => i.symbol).sort().join();

export class Planner {
  /** When each (ship, target) was abandoned on refusals; in memory, so a restart forgets. */
  private refused = new Map<string, Date>();

  constructor(
    private clients: GameReads,
    private knobs: KnobRepo,
    private observations: ObservationRepo,
    private contracts: ContractRepo,
    private marketIntel: MarketIntelRepo,
    private tasks: ShipTaskRepo
  ) {}

  /** The scheduler abandoned `target` (a waypoint or a contract id) for this ship after refusals: see `REFUSED_HOLD_MS`. */
  holdRefused(shipSymbol: string, target: string, at: Date): void {
    this.refused.set(holdKey(shipSymbol, target), at);
  }

  /** The offers each ship left for another because of its mode (meta#545), with where and how it was then. In memory. */
  private left = new Map<string, { state: string; mode: string | undefined; at: Date }>();

  /**
   * Has this ship left this offer and nothing of it changed since, for `REFUSED_HOLD_MS`? Then it is not judged again:
   * no market read for it on every idle tick.
   */
  hasLeft(ship: ShipSnapshot, contractId: string, now: Date): boolean {
    const held = this.left.get(holdKey(ship.symbol, contractId));
    return held?.state === `${placeOf(ship)} ${goodsAboard(ship)}` && now.getTime() - held.at.getTime() < REFUSED_HOLD_MS;
  }

  /** Remembers that this ship leaves the offer; true the first time in this mode, for the one event that says so. */
  leave(ship: ShipSnapshot, contractId: string, now: Date): boolean {
    const key = holdKey(ship.symbol, contractId);
    const first = this.left.get(key)?.mode !== ship.nav.flightMode;
    this.left.set(key, { state: `${placeOf(ship)} ${goodsAboard(ship)}`, mode: ship.nav.flightMode, at: now });
    return first;
  }

  /** What filled each hold no market took (meta#452). In memory: after a restart one more contract finds that out. */
  private unsellable = new Map<string, { goods: string; at: Date }>();

  holdUnsellable(ship: ShipSnapshot, at: Date): void {
    this.unsellable.set(ship.symbol, { goods: goodsAboard(ship), at });
  }

  /**
   * No contract for this ship while its hold is full of those same goods, except one whose good is aboard. For
   * `REFUSED_HOLD_MS` only: a market may start to buy them.
   */
  private barsContracts(ship: ShipSnapshot, now: Date, tradeSymbol?: string): boolean {
    const held = this.unsellable.get(ship.symbol);
    if (held === undefined || now.getTime() - held.at.getTime() >= REFUSED_HOLD_MS) return false;
    if (ship.cargo.units < ship.cargo.capacity || held.goods !== goodsAboard(ship)) return false;
    return !ship.cargo.inventory.some((i) => i.symbol === tradeSymbol);
  }

  isHeld(ship: ShipSnapshot, target: string, now: Date): boolean {
    const at = this.refused.get(holdKey(ship.symbol, target));
    return at !== undefined && now.getTime() - at.getTime() < REFUSED_HOLD_MS;
  }

  /** One system's waypoints, then one read of its stored markets (meta#394, meta#480). */
  async loadSystem(systemSymbol: string): Promise<SystemMap> {
    return await this.mapOf(systemSymbol, await this.clients.getSystemWaypoints(systemSymbol));
  }

  /** Throws when the markets cannot be read, as for the waypoints: nothing is planned on none (meta#480). */
  private async mapOf(systemSymbol: string, waypoints: WaypointSummary[]): Promise<SystemMap> {
    const { refuelPoints, unread, rows } = await storedRefuelPoints(this.clients, systemSymbol, waypoints, (err) => {
      throw err;
    });
    return { waypoints, refuelPoints, unreadMarkets: unread, rows, sites: miningSites(waypoints, rows, unread) };
  }

  /**
   * One fetch of everything a decision depends on: one waypoint lookup and its stored market rows, one credit balance, one calibration, one read
   * of the spend committed by the contract tasks of `fleet` (see `loadShared`).
   */
  async loadContext(systemSymbol: string, fleet: readonly ShipSnapshot[]): Promise<DecisionContext> {
    const [system, shared] = await Promise.all([this.loadSystem(systemSymbol), this.loadShared(fleet)]);
    return contextOf(systemSymbol, system, shared);
  }

  /**
   * What a decision needs that does not depend on the system: the balance, the knobs and the calibration. Split out
   * of `loadContext` so an evaluation of ships in several systems reads it once (meta#192); `contextOf` adds a system.
   *
   * `committedCredits` (meta#198) is what the contract tasks of the ships in `fleet` have yet to buy
   * (`ContractRepo.committedSpend`), read from our DB on every call and never cached: a claim the previous ship's
   * decision committed must count for the next one. Only ships in `fleet` count, so the row of a ship no longer in the
   * fleet reserves nothing; each snapshot's cargo says what its ship already bought and holds.
   */
  async loadShared(fleet: readonly ShipSnapshot[]): Promise<SharedContext> {
    const [agent, knobs] = await Promise.all([this.clients.getAgent(), this.knobs.getValues()]);
    const model = await this.observations.calibrate(priorsFromKnobs(knobs));
    const committedCredits = await this.contracts.committedSpend(fleet, model.fuelCreditsPerUnitDistance);
    return { credits: agent.credits, committedCredits, knobs, model };
  }

  /**
   * Opens a walk (meta#198): one shared read for every decision of one fleet walk; see {@link PlannerWalk}. `systems`
   * holds what the walk has read of them already.
   */
  async openWalk(fleet: readonly ShipSnapshot[], systems: PlannerWalk["systems"] = new Map()): Promise<PlannerWalk> {
    return { shared: await this.loadShared(fleet), systems };
  }

  /** Where live market reads showed each ship cannot get away (meta#500). In memory: a restart costs one more pass. */
  private stuckOnLive = new Map<string, { place: string; at: Date }>();

  /**
   * Does this ship stand where it cannot get away, on markets just read live (meta#500)? If so `canGetAway` says no
   * while it stays there with that fuel, for `REFUSED_HOLD_MS`: a stored row that stays missing would otherwise have
   * every idle tick read every market again.
   */
  holdIfStuck(ship: ShipSnapshot, routeWaypoints: RouteWaypoint[], now: Date): boolean {
    const stuck = isStuck(ship, routeWaypoints);
    if (stuck) this.stuckOnLive.set(ship.symbol, { place: placeOf(ship), at: now });
    return stuck;
  }

  private isStuckOnLive(ship: ShipSnapshot, now: Date): boolean {
    const held = this.stuckOnLive.get(ship.symbol);
    return held?.place === placeOf(ship) && now.getTime() - held.at.getTime() < REFUSED_HOLD_MS;
  }

  /**
   * Can this ship get away from where it is (meta#456)? Asked before contracts are discovered through it, because that
   * accepts. Stored reads only, kept in `systems` for the walk's decisions. An unread system is a no, a malformed
   * answer included (meta#500), and so is a ship that takes no contract for its full hold (meta#452) or that the last
   * live reads showed cannot get away.
   */
  async canGetAway(ship: ShipSnapshot, systems: PlannerWalk["systems"], now: Date): Promise<boolean> {
    if (this.barsContracts(ship, now)) return false;
    if (ship.fuel.capacity === 0) return true;
    if (this.isStuckOnLive(ship, now)) return false;
    try {
      const { waypoints, refuelPoints, unreadMarkets } = await this.systemOf(systems, ship.nav.systemSymbol);
      return !isStuck(ship, toRouteWaypoints(waypoints, refuelPoints, unreadMarkets));
    } catch (err) {
      if (!(err instanceof UpstreamCallError)) logFailure("contract_exit_unread", err);
      return false;
    }
  }

  /** The fuel price every figure is judged at: the calibration's, on the knobs' priors. */
  async fuelPrice(knobs: Parameters<typeof priorsFromKnobs>[0]): Promise<number> {
    return (await this.observations.calibrate(priorsFromKnobs(knobs))).fuelCreditsPerUnitDistance;
  }

  /** One system of a walk, read on first use. A failed read is kept too: the walk reads no system twice (meta#607). */
  private systemOf(systems: PlannerWalk["systems"], systemSymbol: string): Promise<SystemMap> {
    let system = systems.get(systemSymbol);
    if (system === undefined) {
      system = this.loadSystem(systemSymbol);
      systems.set(systemSymbol, system);
    }
    return system;
  }

  /** The decision context of one ship inside a walk: the walk's shared read and system, this decision's committed spend. */
  async walkContext(walk: PlannerWalk, systemSymbol: string, fleet: readonly ShipSnapshot[]): Promise<DecisionContext> {
    const [read, committedCredits] = await Promise.all([this.systemOf(walk.systems, systemSymbol), this.contracts.committedSpend(fleet, walk.shared.model.fuelCreditsPerUnitDistance)]);
    return contextOf(systemSymbol, read, { ...walk.shared, committedCredits });
  }

  /** How long `ship` flies to `target` under the current model; null where it cannot (meta#518). Stored reads only. */
  async flightHours(ship: ShipSnapshot, waypoints: WaypointSummary[], target: string, fleet: readonly ShipSnapshot[]): Promise<number | null> {
    const context = contextOf(ship.nav.systemSymbol, await this.mapOf(ship.nav.systemSymbol, waypoints), await this.loadShared(fleet));
    const route = flightTo(ship, context, target);
    return typeof route === "string" ? null : route.distance / context.model.speedUnitsPerHour;
  }

  /**
   * The ship of `ships` nearest to one of `targets` in its own system, and that waypoint (meta#511); null when none can
   * go. The way is judged as `scoutCandidate` judges it: reachable with a way out, the reserve floor, not held after a
   * refusal; what a market is worth to re-price is not asked. Each ship is judged from where it stands, and a tie goes
   * to the first. The waypoints are the caller's stored ones, so no game call comes of it.
   */
  async nearestScout(
    ships: readonly ShipSnapshot[],
    waypointsOf: ReadonlyMap<string, WaypointSummary[]>,
    targets: ReadonlySet<string>,
    fleet: readonly ShipSnapshot[],
    now: Date
  ): Promise<{ shipSymbol: string; waypoint: string } | null> {
    const inReach = ships.flatMap((ship) => {
      const here = (waypointsOf.get(ship.nav.systemSymbol) ?? []).filter((w) => targets.has(w.symbol));
      return here.length === 0 ? [] : [{ ship, here }];
    });
    if (inReach.length === 0) return null;

    const shared = await this.loadShared(fleet);
    const maps = new Map<string, SystemMap>();
    let best: { shipSymbol: string; waypoint: string; distance: number } | null = null;
    for (const { ship, here } of inReach) {
      const { systemSymbol } = ship.nav;
      const map = maps.get(systemSymbol) ?? (await this.mapOf(systemSymbol, waypointsOf.get(systemSymbol) ?? []));
      maps.set(systemSymbol, map);
      const context = contextOf(systemSymbol, map, shared);
      for (const { symbol } of here) {
        const route = flightTo(ship, context, symbol);
        if (this.isHeld(ship, symbol, now) || typeof route === "string") continue;
        const estimatedCost = route.fuelUsed * context.model.fuelCreditsPerUnitDistance;
        const reserveFloor = context.knobs["credit.reserveFloor"];
        if (breachesReserveFloor({ currentCredits: floorCredits(context), estimatedCost, reserveFloor })) continue;
        if (best === null || route.distance < best.distance) best = { shipSymbol: ship.symbol, waypoint: symbol, distance: route.distance };
      }
    }
    return best === null ? null : { shipSymbol: best.shipSymbol, waypoint: best.waypoint };
  }

  /**
   * The winning target for a ship that needs one — the best mining field, the
   * best accepted-but-unassigned contract, and the most worthwhile market to
   * re-price, compared in the same credits-per-hour units.
   */
  async assignTarget(params: {
    ship: ShipSnapshot;
    now: Date;
    pin?: TaskKind | null;
    /** The ships whose committed contract spend the reserve floor holds back (meta#198); see `loadShared`. */
    fleet: readonly ShipSnapshot[];
    /** The fleet walk this decision belongs to (meta#198): shared reads instead of a fresh context. */
    walk?: PlannerWalk;
  }): Promise<TargetAssignment> {
    const { ship, now, pin = null, fleet, walk } = params;
    const [context, accepted, marketIntel, tasks] = await Promise.all([
      walk === undefined ? this.loadContext(ship.nav.systemSymbol, fleet) : this.walkContext(walk, ship.nav.systemSymbol, fleet),
      this.contracts.listAccepted(),
      this.marketIntel.getAll(),
      // Read per decision, so the second ship of a walk sees the first one's target.
      this.tasks.listAll(),
    ]);

    const acceptedContracts = await this.stillDeliverable(accepted, now);
    const scored = this.scoreKinds(ship, now, context, acceptedContracts, marketIntel, claimedMarkets(tasks, ship.symbol, fleet));
    const { mining } = scored;
    const choice = chooseTarget(scored, ship, pin);
    // What each kind scored on its own, masked or not: the record says what the pin gave up.
    const comparison = {
      miningScore: mining.chosen?.score ?? null,
      contractScore: scored.contract?.score ?? null,
      scoutScore: scored.scout?.score ?? null,
      pinnedKind: pin,
    };

    if (choice?.kind === "contract") {
      const bestContract = choice.contract;
      return {
        kind: "contract",
        contract: bestContract.record,
        detail: decisionDetail("contract", mining.detail, {
          contractId: bestContract.record.contractId,
          contractTravelDistance: round(bestContract.travelDistance, 2),
          contractExpectedProfit: round(bestContract.expectedProfit, 2),
          ...comparison,
          taskWeight: context.knobs["contract.taskWeight"],
          ...(bestContract.operatorAccepted ? { operatorAccepted: true } : {}),
        }),
      };
    }
    if (choice?.kind === "scout") {
      const bestScout = choice.scout;
      return {
        kind: "scout",
        scoutWaypoint: bestScout.waypoint,
        detail: decisionDetail("scout", mining.detail, {
          scoutWaypoint: bestScout.waypoint,
          scoutStaleHours: bestScout.elapsedHours,
          ...comparison,
        }),
      };
    }
    if (choice !== null) {
      return {
        kind: "mine",
        asteroidWaypoint: choice.target,
        detail: decisionDetail("mine", mining.detail, comparison),
      };
    }
    return {
      kind: "none",
      // Under a pin that masked mining, the best field is not what was chosen: the record must not claim one.
      detail: decisionDetail("none", mayDo(ship, pin, "mining") ? mining.detail : { ...mining.detail, chosen: null }, {
        ...comparison,
        contractsConsidered: acceptedContracts.length,
        marketsConsidered: context.marketplaces.length,
        // meta#456: the ship stands where it cannot get away, so nothing is offered until it is rescued.
        ...(isStuck(ship, context.routeWaypoints) ? { noExitInReach: true } : {}),
      }),
    };
  }

  /**
   * The accepted rows the stored copy of the game's contracts still shows deliverable (meta#473): a store read, only
   * when there is a row to judge. Without that read none is known to be deliverable, so this decision gets no contract:
   * one lost tick is cheaper than a purchase for an expired one. Nothing is written, so the next tick asks again.
   */
  async stillDeliverable(accepted: ContractRecord[], now: Date): Promise<ContractRecord[]> {
    try {
      return await this.deliverable(accepted, now);
    } catch (err) {
      logFailure("planner_assignment_contracts_error", err);
      return [];
    }
  }

  /** `stillDeliverable` for a caller that must not take a failed read for "no contract" (meta#518). */
  async deliverable(accepted: ContractRecord[], now: Date): Promise<ContractRecord[]> {
    if (accepted.length === 0) return accepted;
    const offered: Contract[] = await this.clients.getContracts();
    const deadlines = new Map(offered.map((c) => [c.id, c.terms.deadline]));
    return deliverableRows(accepted, offered, now).map((r) => ({ ...r, deadline: deadlines.get(r.contractId) }));
  }

  /**
   * What `ship` would take of the work nobody holds, by the planner's own `scoreKinds` and `chooseTarget`, scouting
   * aside: it earns nothing, so it never stands in the way of work that does (meta#518).
   */
  private freeChoice(ship: ShipSnapshot, pin: TaskKind | null, context: DecisionContext, accepted: ContractRecord[], held: HeldTargets, now: Date) {
    const free = { ...context, sites: new Map([...context.sites].filter(([waypoint]) => !held.fields.has(waypoint))) };
    const open = accepted.filter((c) => !held.contracts.has(c.contractId));
    const scored = this.scoreKinds(ship, now, free, open, [], new Set());
    // Every kind by name: one added to `ScoredKinds` does not compile until it has its line here.
    const earning: Required<ScoredKinds> = { mining: scored.mining, contract: scored.contract, scout: null };
    return chooseTarget(earning, ship, pin);
  }

  /**
   * The best work a ship that does not exist yet would find free (meta#518); null where that earns nothing. A
   * hand-accepted contract gives it no priority. `context.credits` is what would be left after buying it. Pure.
   */
  newShipWork(params: {
    ship: ShipSnapshot;
    fleet: readonly ShipSnapshot[];
    context: DecisionContext;
    accepted: ContractRecord[];
    held: HeldTargets;
    now: Date;
  }): NewShipWork | null {
    const { ship, fleet, accepted, held, now } = params;
    // The yard hands it over with a full tank, so its first trip costs nothing the floor has to cover.
    const context: DecisionContext = { ...params.context, model: modelFor(params.context.model, ship, fleet), fuelAboard: true };
    const unpressed = accepted.map((c) => ({ ...c, operatorAccepted: false }));
    const choice = this.freeChoice(ship, null, context, unpressed, held, now);
    if (choice === null) return null;
    const entry = EARNS[taskKindOf(choice.kind)];
    const work = typeof entry === "function" ? entry(choice, context) : null;
    // A kind weighted 0 scores 0.
    return work !== null && Number.isFinite(work.creditsPerHour) && work.creditsPerHour > 0 ? work : null;
  }

  /** Holds for `held` what an idle ship would earn at (meta#518): the next ship is counted on for something else. */
  holdNextTarget(params: {
    ship: ShipSnapshot;
    pin: TaskKind | null;
    context: DecisionContext;
    accepted: ContractRecord[];
    held: HeldTargets;
    now: Date;
  }): void {
    const { ship, pin, context, accepted, held, now } = params;
    const choice = this.freeChoice(ship, pin, context, accepted, held, now);
    if (choice?.kind === "mine") held.fields.add(choice.target);
    if (choice?.kind === "contract") held.contracts.add(choice.target);
  }

  /**
   * What a ship could do now and what it is doing, from the same scoring `assignTarget` decides by (meta#192): one
   * option per kind that has viable work, best first (at most three), none for a kind with nothing worthwhile. Pure
   * over what the caller already read: it calls no client and writes nothing. A pin does not filter the options: the
   * operator sees what each kind is worth, and what the pin gives up. A kind the ship cannot do (`cannotDo`, meta#320)
   * is dropped before the best is picked, by the same rule `assignTarget` masks it with (meta#198), so the percentages
   * measure what is left.
   */
  evaluateShip(params: {
    ship: ShipSnapshot;
    task: ShipTask | null;
    /** The contract row the task works, whatever its status; null when the task is not a contract task or the row is gone. */
    taskContract: ContractRecord | null;
    context: DecisionContext;
    accepted: ContractRecord[];
    marketIntel: MarketIntel[];
    /** Markets other ships' scout tasks target (meta#458): no scout option, though the ship's own target keeps its score. */
    claimedMarkets: ReadonlySet<string>;
    now: Date;
    /** The task is interrupted (meta#484): a press may replace it, so it has a proposal as an idle ship does. */
    interrupted?: boolean;
  }): { current: EvaluationCurrent | null; options: EvaluationOption[]; offOptions: EvaluationOffOption[]; proposal: EvaluationProposal | null } {
    const { ship, task, taskContract, context, accepted, marketIntel, now } = params;
    const scored = this.scoreKinds(ship, now, context, accepted, marketIntel, params.claimedMarkets);

    const all: { kind: TaskKind; target: string; score: number; forced: boolean }[] = [];
    if (scored.mining.chosen !== null) all.push({ kind: "mining", target: scored.mining.chosen.waypoint, score: scored.mining.chosen.score, forced: false });
    if (scored.contract !== null) {
      all.push({ kind: "contract", target: scored.contract.record.contractId, score: scored.contract.score, forced: scored.contract.operatorAccepted });
    }
    if (scored.scout !== null) all.push({ kind: "scout", target: scored.scout.waypoint, score: scored.scout.score, forced: false });
    // A hand-accepted contract (meta#193) is what `assignTarget` takes whatever its score, so it comes first, at 0%, with
    // its real (possibly non-positive) credits per hour. The others are measured against the best positive score, so
    // no percentage is negative and none divides by zero.
    const found = all.filter((o) => cannotDo(ship, o.kind) === null);
    found.sort((a, b) => Number(b.forced) - Number(a.forced) || b.score - a.score);
    const best = Math.max(0, ...found.map((o) => o.score));
    const options = found.map((o) => ({
      kind: o.kind,
      target: o.target,
      creditsPerHour: round(o.score, 2),
      differencePercent: o.forced || best <= 0 ? 0 : round(((best - o.score) / best) * 100, 1),
    }));

    const offOptions = this.scoreSwitchedOff(ship, now, context, accepted);
    const proposalFor = (pin: TaskKind | null): EvaluationProposal | null => {
      const choice = chooseTarget(scored, ship, pin);
      return choice === null ? null : { kind: taskKindOf(choice.kind), target: choice.target };
    };
    // The planner assigns only to an idle ship, so otherwise only an interrupted one has a proposal (meta#484).
    if (task === null || isIdle(task)) return { current: null, options, offOptions, proposal: proposalFor(task?.pinnedKind ?? null) };
    let score: number | null = null;
    let target: string;
    switch (task.taskKind) {
      case "mining":
        target = task.asteroidWaypoint ?? "";
        // Scored on its own: the recorded candidates are only the best placed ones (meta#532).
        score = context.sites.has(target) && !this.isHeld(ship, target, now) ? (miningCandidate(ship, context, target).score ?? null) : null;
        break;
      case "scout": {
        target = task.asteroidWaypoint ?? "";
        score = this.scoutCandidate(ship, target, marketIntel, now, context)?.score ?? null;
        break;
      }
      // meta#515: nothing scores siphoning yet, so a running cycle has no figure.
      case "siphon":
      case "construction":
      // meta#483: nothing scores trading yet.
      case "trade":
        target = task.asteroidWaypoint ?? "";
        break;
      case "contract":
        target = task.contractId ?? "";
        score = taskContract === null ? null : (this.contractScoreOf(taskContract, ship, context)?.score ?? null);
        break;
    }
    return {
      current: { kind: task.taskKind, target, creditsPerHour: score !== null && Number.isFinite(score) ? round(score, 2) : null },
      options,
      offOptions,
      proposal: params.interrupted === true ? proposalFor(task.pinnedKind) : null,
    };
  }

  /** The kinds a weight of 0 switches off, scored as at weight 1 (meta#484): every other rule applies unchanged. Best first. */
  private scoreSwitchedOff(ship: ShipSnapshot, now: Date, context: DecisionContext, accepted: ContractRecord[]): EvaluationOffOption[] {
    const atOne = (knob: "mine.taskWeight" | "contract.taskWeight"): DecisionContext => ({ ...context, knobs: { ...context.knobs, [knob]: 1 } });
    const off: EvaluationOffOption[] = [];
    // A hand-accepted contract first, as in `options`: the planner takes it whatever mining scores.
    let forced: string | null = null;
    if (context.knobs["mine.taskWeight"] === 0) {
      const { chosen } = this.scoreMining(ship, now, atOne("mine.taskWeight"));
      if (chosen !== null) off.push({ kind: "mining", target: chosen.waypoint, creditsPerHour: round(chosen.score, 2) });
    }
    if (context.knobs["contract.taskWeight"] === 0) {
      const best = this.scoreContracts(accepted, ship, now, atOne("contract.taskWeight"));
      if (best !== null) off.push({ kind: "contract", target: best.record.contractId, creditsPerHour: round(best.score, 2) });
      if (best?.operatorAccepted === true) forced = best.record.contractId;
    }
    return off.filter((o) => cannotDo(ship, o.kind) === null).sort((a, b) => Number(b.target === forced) - Number(a.target === forced) || b.creditsPerHour - a.creditsPerHour);
  }

  /** Every kind scored against the same context: the one step `assignTarget` decides from. */
  private scoreKinds(
    ship: ShipSnapshot,
    now: Date,
    context: DecisionContext,
    accepted: ContractRecord[],
    marketIntel: MarketIntel[],
    claimed: ReadonlySet<string>
  ): ScoredKinds {
    return {
      mining: this.scoreMining(ship, now, context),
      contract: this.scoreContracts(accepted, ship, now, context),
      scout: this.scoreScouting(ship, marketIntel, now, context, claimed),
    };
  }

  /**
   * The trade that would earn `ship` the most per hour, of market-service's opportunities (meta#483). **Starts nothing**:
   * Shadow logs it. No part of `scoreKinds`, so no other kind's decision depends on it.
   */
  async bestTrade(params: {
    ship: ShipSnapshot;
    now: Date;
    fleet: readonly ShipSnapshot[];
    walk: PlannerWalk;
    opportunities: readonly TradeOpportunity[];
  }): Promise<BestTrade | null> {
    const { ship, now, fleet, walk, opportunities } = params;
    if (opportunities.length === 0) return null;
    const [context, tasks] = await Promise.all([this.walkContext(walk, ship.nav.systemSymbol, fleet), this.tasks.listAll()]);
    const trading = { ...context, now, taken: await this.takenPairs(tasks, ship.symbol, fleet) };
    let best: BestTrade | null = null;
    for (const opportunity of opportunities) {
      const figures = tradeCandidate(ship, opportunity, trading);
      if ("reason" in figures) continue;
      const creditsPerHour = figures.profit / figures.hours;
      if (best === null || creditsPerHour > best.creditsPerHour) best = { ...opportunity, ...figures, creditsPerHour };
    }
    return best;
  }

  /** What no trade of `shipSymbol` may buy: another ship's trade, or what a contract ship has still to buy. */
  private async takenPairs(tasks: readonly ShipTask[], shipSymbol: string, fleet: readonly ShipSnapshot[]): Promise<Set<string>> {
    const taken = new Set<string>();
    for (const task of tasks) {
      if (task.shipSymbol === shipSymbol) continue;
      if (task.taskKind === "trade" && task.tradeSymbol !== null && task.marketWaypoint !== null) {
        taken.add(tradePair(task.tradeSymbol, task.marketWaypoint));
      }
      if (task.taskKind !== "contract" || task.contractId === null) continue;
      const record = await this.contracts.get(task.contractId);
      const ship = fleet.find((s) => s.symbol === task.shipSymbol);
      if (record?.procurementMarket == null || ship === undefined) continue;
      if (record.unitsRequired - task.unitsDelivered > heldOf(ship, record)) {
        taken.add(tradePair(record.tradeSymbol, record.procurementMarket));
      }
    }
    return taken;
  }

  /**
   * Scores the asteroids in the ship's system and picks the best one.
   *
   * An asteroid's revenue estimate comes from cycles completed there where
   * there are any, the fleet-wide average where there aren't, and the cold-start
   * prior only when nothing has been mined at all — so a rich one beats a
   * closer poor one once the fleet has flown enough to know the difference.
   *
   * A system can hold dozens (meta#532), so they are taken in the order of the
   * score a straight flight out would give (no route scores higher) and routed
   * until {@link MINING_CANDIDATES} viable ones are found.
   */
  private scoreMining(ship: ShipSnapshot, now: Date, context: DecisionContext): MiningScoring {
    const { model, knobs, credits, sites } = context;
    const from = context.routeWaypoints.find((w) => w.symbol === ship.nav.waypointSymbol);
    const ordered = context.routeWaypoints
      .filter((w) => sites.has(w.symbol) && !this.isHeld(ship, w.symbol, now))
      .map((w) => {
        const straight = from === undefined ? 0 : Math.round(Math.hypot(w.x - from.x, w.y - from.y));
        return { symbol: w.symbol, bound: sites.get(w.symbol) === "no-buyer" ? -1 : cycleScore(context, w.symbol, straight).score };
      })
      .sort((a, b) => b.bound - a.bound);

    const routed: PlannerCandidate[] = [];
    let chosen: ScoredCandidate | null = null;
    let viable = 0;
    for (const { symbol } of ordered) {
      const candidate = miningCandidate(ship, context, symbol);
      routed.push(candidate);
      if (!isViableMining(candidate)) continue;
      if (chosen === null || candidate.score > chosen.score) chosen = candidate;
      if (++viable === MINING_CANDIDATES) break;
    }
    const candidates = routed.slice(0, MINING_CANDIDATES);
    if (chosen !== null && !candidates.includes(chosen)) candidates.push(chosen);

    return {
      chosen,
      detail: {
        shipSymbol: ship.symbol,
        systemSymbol: context.systemSymbol,
        shipWaypoint: ship.nav.waypointSymbol,
        currentCredits: credits,
        // What the floor held back for contracts already assigned (meta#198): replay judges the floor on the same number.
        committedCredits: context.committedCredits,
        candidates,
        asteroidsConsidered: ordered.length,
        chosen: chosen?.waypoint ?? null,
        knobsUsed: knobs,
        // The calibrated numbers actually scored with, and where each came
        // from. Without this a replay can reproduce the arithmetic but not the
        // beliefs it ran on, which is the half that usually explains a
        // surprising decision.
        model: modelSummary(model),
      },
    };
  }

  /**
   * The best accepted contract nobody is working yet. Gets the same
   * reserve-floor protection mining candidates get: totalPayment minus
   * expectedProfit is procurement plus travel combined, a conservative upper
   * bound on what the contract spends before its payment lands. The floor is
   * judged on the row (the discovery route), not per ship, so this and the
   * contracts read agree (meta#321). Scored from `ship`'s own position.
   */
  private scoreContracts(accepted: ContractRecord[], ship: ShipSnapshot, now: Date, context: DecisionContext): ScoredContract | null {
    const { knobs } = context;
    const credits = floorCredits(context);
    // The operator's ruling (meta#193) bypasses the profit threshold only: with the contract weight at 0 contracts are off.
    const handAcceptedCounts = knobs["contract.taskWeight"] > 0;
    let best: ScoredContract | null = null;
    for (const row of accepted) {
      // A put-off or half-bought contract (meta#607) is judged anew on the prices stored and seen. None above 0 in time:
      // a put-off one waits; a half-bought one goes as its row stands, and the price on the spot judges it.
      const anew = row.putOffAt !== undefined || isHalfBought(row) ? this.takenUp(row, ship, now, context) : null;
      // With everything owed aboard only the flight decides, so one that arrives too late does not go as it stands.
      const record = anew ?? (row.putOffAt === undefined && !(isHalfBought(row) && heldOf(ship, row) >= row.unitsRequired) ? row : null);
      if (!record?.procurementMarket) continue; // evaluated as unworkable — nowhere to buy the good
      if (this.isHeld(ship, record.contractId, now) || this.barsContracts(ship, now, record.tradeSymbol)) continue;
      // The one floor rule, shared with the contracts read's `waiting: reserve-floor`. A hand-accepted contract waits here too.
      if (contractBreachesReserveFloor({ contract: record, currentCredits: credits, reserveFloor: knobs["credit.reserveFloor"] })) continue;
      const scored = this.contractScoreOf(record, ship, context);
      if (scored === null) continue; // no route from this ship's position (another system, unreachable): skipped for it
      // meta#545: a ship whose mode burns more than the row was priced at is held to the floor on its own figure too.
      const dearer = { ...record, expectedProfit: record.expectedProfit - scored.extraFuel * context.model.fuelCreditsPerUnitDistance };
      if (contractBreachesReserveFloor({ contract: dearer, currentCredits: credits, reserveFloor: knobs["credit.reserveFloor"] })) continue;
      const operatorAccepted = record.operatorAccepted && handAcceptedCounts;
      // Judged anew means judged above 0 by `takenUp`; a half-bought one is judged again before anything is bought.
      if (!operatorAccepted && anew === null && !isHalfBought(record) && scored.score <= 0) continue;
      const candidate = { record, ...scored, operatorAccepted };
      if (best === null || beatsContract(candidate, best)) best = candidate;
    }
    return best;
  }

  /**
   * A contract as `ship` would take it up again (meta#607): bought at the market with the best result, or null when
   * none is above 0 in time. A price seen on the spot stands until that market is read anew. Stored reads only.
   * `expectedProfit` and `travelDistance` are the row's baseline for this ship's trip: every unit owed at that price,
   * or, half-bought, the rest (`restFigures`). Without a deadline nothing can be judged.
   */
  takenUp(record: ContractRecord, ship: ShipSnapshot, now: Date, context: DecisionContext, delivered = 0, losing = false): ContractRecord | null {
    if (record.deadline === undefined) return null;
    const { model, routeWaypoints } = context;
    const owed = record.unitsRequired - delivered;
    const contract = {
      totalPayment: record.totalPayment,
      goodsSpent: record.goodsSpent ?? 0,
      onFulfilled: record.onFulfilled,
      tradeSymbol: record.tradeSymbol,
      destinationWaypoint: record.destinationWaypoint,
      owed,
      deadline: record.deadline,
    };
    const judging = { contract, ship, routeWaypoints, fuelCreditsPerUnitDistance: model.fuelCreditsPerUnitDistance };
    // Half-bought with everything owed aboard: nothing is left to buy and no market decides, only the flight, which
    // goes by the market as the task does (meta#607).
    const held = heldOf(ship, record);
    if (isHalfBought(record) && held >= owed) {
      const via = record.procurementMarket;
      if (via !== null && !arrivesInTime(now, secondsToDeliver(judging, via, 1), record.deadline)) return null;
      return { ...record, expectedProfit: record.onFulfilled ?? 0, restUnits: 0 };
    }
    const best = judgeMarkets({ ...judging, markets: context.rows.values(), seen: record.seenPrices ?? {}, now, losing }).at(0);
    if (best === undefined) return null;
    const fuelCredits = best.distance * model.fuelCreditsPerUnitDistance;
    return {
      ...record,
      procurementMarket: best.waypoint,
      cycleHours: cycleHours({ distance: best.distance, speedUnitsPerHour: model.speedUnitsPerHour, overheadHours: model.transactOverheadHours }),
      ...(isHalfBought(record)
        ? restFigures(best, owed - held, model.fuelCreditsPerUnitDistance)
        : {
            restUnits: undefined,
            travelDistance: best.distance,
            // Over every unit of the row: `committedSpend` takes from it the share still to buy.
            expectedProfit: contractResult({ totalPayment: record.totalPayment, goodsSpent: 0, unitsLeft: record.unitsRequired, price: best.price, fuelCredits }),
          }),
    };
  }

  /**
   * One contract's score for one ship, with no viability rule applied: what `scoreContracts` ranks by, and what an
   * evaluation reports for the contract a ship is working (meta#192), whatever its status. Null when the ship has no
   * route to the contract (the market or the delivery point is outside the system's routes, or out of fuel range).
   *
   * The row freezes the discovering ship's baseline: `expectedProfit` and `travelDistance`, from that ship's position
   * (meta#321). Another ship's profit is that baseline plus the fuel difference of its own route
   * (ship -> market -> delivery point, then back and forth for the trips this ship's hold needs (meta#465), over the
   * routes already loaded: no game call). The market price of the goods
   * stays frozen, since this decision has not re-read it. Cycle time is re-derived from the ship's distance under the
   * *current* model, not read back as frozen at discovery: mining is always scored on today's calibration, so a
   * contract evaluated on a cold fleet at the prior speed used to be compared against mining scores that had since
   * doubled.
   *
   * The legs are judged by `planTrip`, the function travel flies by (meta#457): a leg starts on a full tank only
   * at a refuel point, the first on the fuel aboard otherwise, each later one on what the one before leaves.
   *
   * Fuel is priced by distance here, as the frozen baseline is, even for a fuel-free ship (meta#198): pricing only
   * this ship's legs by `fuelUsed` against a distance-priced baseline would credit it the discoverer's fuel. That
   * overstates a fuel-free ship's cost, the safe side; such a ship (a probe) has no hold and is masked off contracts.
   */
  private contractScoreOf(
    record: ContractRecord,
    ship: ShipSnapshot,
    context: DecisionContext
  ): { score: number; expectedProfit: number; travelDistance: number; extraFuel: number } | null {
    const { knobs, model, routeWaypoints } = context;
    // A row that holds no route is not judged over one below, so this is asked first (meta#456).
    if (isStuck(ship, routeWaypoints)) return null;
    let travelDistance = record.travelDistance;
    let expectedProfit = record.expectedProfit;
    let extraFuel = 0;
    let hours = record.cycleHours; // recorded before travel_distance existed: the frozen score stands
    if (record.travelDistance > 0) {
      if (record.procurementMarket === null) return null;
      const trips = tripsFor(record.unitsRequired, contractHold(ship.cargo, record.tradeSymbol));
      const targets = roundTrips(record.procurementMarket, record.destinationWaypoint, trips);
      const trip = tripOutOf(ship)(routeWaypoints, ship.nav.waypointSymbol, targets, ship.fuel.current, ship.fuel.capacity);
      if (trip === null) return null;
      travelDistance = trip.distance;
      // What the ship's mode burns (meta#545); a ship without a tank is priced by distance, as said above.
      const burnt = fuelBurnt(ship, targets, trip.distance);
      extraFuel = Math.max(0, burnt - trip.distance);
      expectedProfit = record.expectedProfit - (burnt - record.travelDistance) * model.fuelCreditsPerUnitDistance;
      hours = cycleHours({
        distance: travelDistance,
        speedUnitsPerHour: model.speedUnitsPerHour,
        overheadHours: model.transactOverheadHours,
      });
    }
    return { score: contractScore({ expectedProfit, cycleHours: hours, taskWeight: knobs["contract.taskWeight"] }), expectedProfit, travelDistance, extraFuel };
  }

  /**
   * The market most worth a pricing trip. A market's value grows linearly with
   * how long since a ship last read it in person, and drops to zero the moment
   * one does — which is what makes the planner rotate through markets on its
   * own, with no cooldown or round-robin.
   */
  private scoreScouting(
    ship: ShipSnapshot,
    marketIntel: MarketIntel[],
    now: Date,
    context: DecisionContext,
    claimed: ReadonlySet<string>
  ): { waypoint: string; score: number; elapsedHours: number } | null {
    let best: { waypoint: string; score: number; elapsedHours: number } | null = null;
    for (const marketplace of context.marketplaces) {
      if (claimed.has(marketplace.symbol) || this.isHeld(ship, marketplace.symbol, now)) continue;
      const scored = this.scoutCandidate(ship, marketplace.symbol, marketIntel, now, context);
      if (scored !== null && scored.score > 0 && (best === null || scored.score > best.score)) {
        best = { waypoint: marketplace.symbol, ...scored };
      }
    }
    return best;
  }

  /**
   * What re-pricing one market is worth to this ship, or null when it is not an option at all (scouting switched
   * off, not reachable, would breach the reserve floor, priced this instant, held after a price-less read). No positivity rule: `scoreScouting` ranks
   * by it, an evaluation reports it for the market a ship is working (meta#192).
   */
  private scoutCandidate(
    ship: ShipSnapshot,
    marketplaceSymbol: string,
    marketIntel: MarketIntel[],
    now: Date,
    context: DecisionContext
  ): { score: number; elapsedHours: number } | null {
    const { knobs, model } = context;
    const credits = floorCredits(context);
    const creditsPerRefresh = knobs["scout.creditsPerRefresh"];
    const stalenessThresholdHours = knobs["scout.stalenessThresholdHours"];
    if (creditsPerRefresh <= 0 || stalenessThresholdHours <= 0) return null;

    // A market nobody has ever priced is the most valuable to visit, but the
    // value has to stay finite or it would beat every other kind of work
    // forever. Ten thresholds' worth is "very stale" without being infinite.
    const unpricedAt = this.marketIntel.unpricedAt(marketplaceSymbol);
    if (unpricedAt !== undefined && now.getTime() - unpricedAt.getTime() < UNPRICED_HOLD_MS) return null;
    // After the hold the market ages from the attempt: "never seen" would outrank every priced market once an hour.
    const intel = marketIntel.find((m) => m.waypoint === marketplaceSymbol)?.lastRefreshedAt;
    const refreshedAt = unpricedAt !== undefined && (intel === undefined || unpricedAt > intel) ? unpricedAt : intel;
    const elapsedHours =
      refreshedAt !== undefined ? (now.getTime() - refreshedAt.getTime()) / 3_600_000 : stalenessThresholdHours * 10;
    if (elapsedHours <= 0) return null;

    const route = flightTo(ship, context, marketplaceSymbol);
    if (typeof route === "string") return null;
    const estimatedCost = route.fuelUsed * model.fuelCreditsPerUnitDistance;
    if (breachesReserveFloor({ currentCredits: credits, estimatedCost, reserveFloor: knobs["credit.reserveFloor"] })) return null;

    const { score } = scoutScore({
      distance: route.distance,
      elapsedHours,
      stalenessThresholdHours,
      creditsPerRefresh,
      speedUnitsPerHour: model.speedUnitsPerHour,
      // Not the mining overhead: that is calibrated as the residual of
      // mining cycles, so it includes survey, extraction and cooldown a
      // scout never performs. Charging it here inflated a ten-minute
      // pricing trip to something like half an hour and biased every
      // comparison toward mining, systematically rather than as noise.
      overheadHours: model.transactOverheadHours,
    });
    return { score, elapsedHours };
  }

  /**
   * Is this contract worth accepting? For each in-system market selling what it
   * wants, route through there to the delivery point and subtract; the reachable
   * one with the highest expected profit is the contract's (meta#462), and it is
   * unreachable only when none of them is reachable. Pure arithmetic over an already-loaded context and already-read
   * markets, so evaluating many contracts costs one fetch of each, not one per
   * contract. Runs once per contract, when it's first seen; the result is
   * frozen into the contract record as the discovering ship's baseline;
   * `contractScoreOf` adjusts it to each ship's own position (meta#321).
   *
   * v1 simplification: only the contract's first deliverable is evaluated.
   */
  evaluateContract(params: { contract: Contract; ship: ShipSnapshot; context: DecisionContext; markets: MarketData[] }): ContractEvaluation {
    const { contract, ship, context, markets } = params;
    const { model, routeWaypoints } = context;
    const unviable = (reason: string, extra: Record<string, unknown> = {}): ContractEvaluation => ({
      procurementMarket: null,
      expectedProfit: -Infinity,
      cycleHours: 0,
      travelDistance: 0,
      detail: { contractId: contract.id, reason, ...extra },
    });

    const deliverable = contract.terms.deliver.at(0);
    if (deliverable === undefined) return unviable("no deliverables");

    const sellers = markets.flatMap((market) => {
      const good = market.tradeGoods?.find((g) => g.symbol === deliverable.tradeSymbol);
      return good === undefined ? [] : [{ waypoint: market.symbol, price: good.purchasePrice, readAt: market.readAt, volume: tradeVolumeOf(market, deliverable.tradeSymbol) }];
    });
    if (sellers.length === 0) return unviable(`no market in ${context.systemSymbol} sells ${deliverable.tradeSymbol}`);

    // fuel.capacity, not fuel.current: a decline lasts until newer prices are read, so the first leg is judged on a full tank wherever
    // this ship stands. The second leg is judged on the most any ship could have left at the market (meta#394): a
    // full tank at a refuel point, else a tank minus the way there from the nearest refuel point or from this ship.
    // shortcut: no search for a better last stop before a market without FUEL; upgrade if viable contracts are declined.
    // A hold too small for the whole load means more trips (meta#465), by the capacity: a decline outlasts the ship's hold, so cargo
    // passing through does not count.
    const tank = ship.fuel.capacity;
    const unitsRequired = deliverable.unitsRequired - deliverable.unitsFulfilled;
    const trips = tripsFor(unitsRequired, ship.cargo.capacity);
    // meta#490: and judged as in CRUISE, for the same reason: a flight mode is the ship's state, not the contract's.
    const cruising = { ...ship, nav: { ...ship.nav, flightMode: "CRUISE" } };
    const totalPayment = contract.terms.payment.onAccepted + contract.terms.payment.onFulfilled;
    const through = ({ waypoint, price, readAt, volume }: (typeof sellers)[number]) => {
      const toMarket = fuelAwareRoute(routeWaypoints, ship.nav.waypointSymbol, waypoint, tank, tank);
      if (toMarket === null) return [];
      const onward = roundTrips(waypoint, deliverable.destinationSymbol, trips).slice(1);
      const fromMarket = tripOutOf(cruising)(routeWaypoints, waypoint, onward, bestFuelAt(waypoint, tank, ship, context), tank);
      if (fromMarket === null) return [];
      const travelDistance = toMarket.distance + fromMarket.distance;
      const travelCost = travelDistance * model.fuelCreditsPerUnitDistance;
      const procurementCost = unitsRequired * price;
      const expectedProfit = contractResult({ totalPayment, goodsSpent: 0, unitsLeft: unitsRequired, price, fuelCredits: travelCost });
      return [{ waypoint, price, readAt, volume, travelDistance, travelCost, procurementCost, expectedProfit }];
    };
    // The highest expected profit: it passes the threshold and the reserve floor if any market does. A tie keeps the first.
    const routed = sellers.flatMap(through).sort((x, y) => y.expectedProfit - x.expectedProfit);
    // meta#545: outside CRUISE the ship that would take it must also fly it all in its own mode, every load and the way
    // out, on what is aboard. That judges the accept only, never a decline. Loads by the room left, as the assignment
    // counts them.
    const flownHere = tank === 0 || fliesStops(ship) ? [] : routed.flatMap((candidate) => {
      const loads = tripsFor(unitsRequired, contractHold(ship.cargo, deliverable.tradeSymbol));
      const targets = roundTrips(candidate.waypoint, deliverable.destinationSymbol, loads);
      const trip = tripOutOf(ship)(routeWaypoints, ship.nav.waypointSymbol, targets, ship.fuel.current, tank);
      if (trip === null) return [];
      const fuelCredits = fuelBurnt(ship, targets, trip.distance) * model.fuelCreditsPerUnitDistance;
      const { price } = candidate;
      return [{ candidate, expectedProfit: contractResult({ totalPayment, goodsSpent: 0, unitsLeft: unitsRequired, price, fuelCredits }) }];
    }).sort((x, y) => y.expectedProfit - x.expectedProfit);
    const own = flownHere.at(0);
    const best = routed.at(0);
    if (best === undefined) {
      const cheapest = sellers.reduce((x, y) => (y.price < x.price ? y : x));
      return unviable("unreachable route", { procurementMarket: cheapest.waypoint });
    }
    const judged = (chosen: typeof best): ContractEvaluation => {
      const { volume, travelDistance, travelCost, procurementCost, expectedProfit } = chosen;

      // A contract cycle docks, buys, flies and delivers — no survey, no
      // extraction, no cooldown — so it is not charged the mining overhead.
      const hours = cycleHours({
        distance: travelDistance,
        speedUnitsPerHour: model.speedUnitsPerHour,
        overheadHours: model.transactOverheadHours,
      });

      return {
        procurementMarket: chosen.waypoint,
        expectedProfit,
        cycleHours: hours,
        travelDistance,
        detail: {
          contractId: contract.id,
          tradeSymbol: deliverable.tradeSymbol,
          unitsRequired,
          trips,
          // meta#472: the trades that take, each one tick. No price slope is counted (parked).
          ...(volume === null ? {} : { purchases: purchasesNeeded(unitsRequired, ship.cargo.capacity, volume) }),
          destinationWaypoint: deliverable.destinationSymbol,
          procurementMarket: chosen.waypoint,
          procurementPricePerUnit: chosen.price,
          ...(chosen.readAt === undefined ? {} : { procurementPriceReadAt: chosen.readAt }),
          procurementCost,
          travelDistance,
          travelCost,
          cycleHours: hours,
          totalPayment,
          expectedProfit,
          model: modelSummary(model),
        },
      };
    };
    if (tank === 0 || fliesStops(ship)) return judged(best);
    return { ...judged(best), ownMode: own === undefined ? null : { expectedProfit: own.expectedProfit, evaluation: judged(own.candidate) } };
  }
}
