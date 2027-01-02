import type { Clock } from "./clock";
import type { RestFigures } from "./contractFigures";
import type { HandWork } from "./contractHandWork";
import type { GameClients, MarketData, NavRoute, ShipSnapshot } from "./gameClients";
import { UpstreamCallError } from "./gameClients";
import { logFailure } from "./failureDetail";
import { sellsFuel, storedRefuelPoints } from "./refuelPoints";
import { planTrip, planTripOut, straightTrip, straightTripOut, toRouteWaypoints, type TripPlan } from "./routeCost";
import type { ShipTask, TaskPhase } from "./shipTaskRepo";

/**
 * What every kind of task shares.
 *
 * A task advances one ship by **exactly one atomic action per call** — dispatch a command, or resolve an elapsed wait,
 * never both. That granularity is what lets pause take effect between actions instead of mid-cycle. Advancing is free
 * of database access: it takes a ship and a task and returns the next task, and anything worth remembering rides out on
 * the `TickResult` for the scheduler to persist.
 *
 * Travelling, docking and refuelling are identical whatever the ship is doing it for, so they live here; the routines
 * (`routine.ts`) say which step comes after which.
 */

/** Something the fleet learned from this tick, for the scheduler to persist. See observations.ts. */
export interface TickObservations {
  /** A completed flight: how far it went, how long it took. */
  travel?: { distance: number; hours: number };
  /** A refuel: what it cost, with `distance` holding the market units bought (100 fuel each, see observations.ts). */
  refuel?: { distance: number; fuelCredits: number };
  /** A finished mine-and-sell cycle: what the field was worth this time around. */
  miningCycle?: {
    asteroidWaypoint: string;
    revenue: number;
    cycleHours: number;
    travelDistance: number;
    unitsExtracted: number;
    /** Who gathered it (meta#515): each kind learns from its own cycles. Unset: mining. */
    workKind?: "mining" | "siphon";
  };
  /** Markets whose prices a docked ship read this tick — the only kind of read that actually refreshes them. */
  marketsRefreshed?: string[];
  /** Markets that answered a ship docked there without prices (meta#460): held back from scouting for a while. */
  marketsUnpriced?: string[];
}

/** One flight the autopilot made, as the navigate answer and the stored ship copy tell it (meta#392). Null: not said. */
export interface FlightRecord {
  shipSymbol: string;
  frameSymbol: string | null;
  engineSymbol: string | null;
  flightMode: string | null;
  originWaypoint: string | null;
  destinationWaypoint: string;
  distance: number | null;
  fuelConsumed: number | null;
  hours: number | null;
}

/** The price a market asks on the spot (null: it shows none for the good) and what finishing there would lose. */
export interface TooDear {
  market: string;
  price: number | null;
  loss: number | null;
  /** When the market says it was read; absent where it does not. */
  readAt?: string;
}

export interface TickResult {
  /** The ship goes to the operator with the save (meta#589), for this reason. */
  handOver?: "construction_leftover";
  /** This action is no progress (meta#634): the failure counts stay. */
  keepsFailures?: boolean;
  /** A supply's answer (meta#589): the site's counts, stored with the task. */
  supplied?: { waypoint: string; materials: { tradeSymbol: string; required: number; fulfilled: number }[] };
  /** A second event of the same step, logged after `event`. */
  also?: {
    event: string;
    detail: Record<string, unknown>;
    /** Where the step ends the cycle, written with that save or not at all: it raises an alert (meta#483). */
    withSave?: boolean;
  };
  /** Set by a purchase that another batch follows (meta#472): the game answered this one, so its sent mark is cleared. */
  moreToBuy?: boolean;
  /** Credits a trade's purchase cost (meta#483): the walk's balance drops by them, its reservation has already. */
  paid?: number;
  /** Credits a purchase for the task's contract cost (meta#607), saved with the task. */
  spent?: number;
  /** With `spent`: the figures of the rest of a half-bought contract, saved with the money (meta#607). */
  rest?: RestFigures;
  /** Set where buying the rest at the docked market would lose money (meta#607): nothing was bought. */
  tooDear?: TooDear;
  /** Set with `giveBack` (meta#472): the reserve floor holds back even the first batch. */
  unaffordable?: boolean;
  task: ShipTask;
  event: string;
  detail: Record<string, unknown>;
  observations?: TickObservations;
  /** Set by the step that navigated. Not an observation: the scheduler writes it even for a discarded result. */
  flight?: FlightRecord;
  /**
   * Set only by the contract routine, when the stored copy shows the operator settled the contract by hand before a
   * purchase (meta#353). The task is unchanged and nothing was bought; the scheduler applies the outcome instead
   * of saving the task.
   */
  handWork?: HandWork;
  /**
   * Set only by the contract routine (meta#490): the ship cannot fly to the delivery point, so nothing was bought. The
   * scheduler hands the contract back instead of saving the task.
   */
  giveBack?: boolean;
  /** With `giveBack`: no market buys what fills the hold (meta#452), so the ship takes no contract while it is full. */
  unsellable?: boolean;
  /** With `giveBack`: the contract's deadline has passed (meta#452). */
  expired?: boolean;
  /**
   * The ship cannot go on and nothing was done (meta#393). The scheduler does not save the task, so `ship_idle` still
   * sees it standing, and logs the event once per spell.
   */
  stalled?: boolean;
  /** Set by the step that ends a cycle's work (meta#492): the scheduler reports it once the step is saved. */
  finished?: boolean;
}

/** Everything a task needs to advance one ship by one action. */
export interface TaskContext {
  task: ShipTask;
  ship: ShipSnapshot;
  clients: GameClients;
  clock: Clock;
}

/** What the scheduler knows about this step's purchase (meta#484). */
export interface PurchaseGuard {
  /** A confirmed cycle already sent its purchase and the row has not moved on: its outcome is unknown, nothing is bought again. */
  alreadySent?: boolean;
  /** The money of the open purchases of other ships (meta#606), which the balance may not have paid yet. */
  openBuys?: () => Promise<number>;
  /** What the other ships' work has yet to spend (`ContractRepo.committedSpend`), for a trade's purchase (meta#483). */
  committedByOthers?: () => Promise<number>;
  /** `credit.reserveFloor`, read only before a purchase whose price is known (meta#472). */
  reserveFloor?: () => Promise<number>;
  /** Persists the count of a stop's live market reads (meta#607), before the read is sent. */
  noteStopRead?: (task: ShipTask) => Promise<void>;
  /** The fuel price the purchase is judged with (meta#607); unset, fuel costs nothing. */
  fuelPrice?: () => Promise<number>;
  /** Runs right before the purchase is handed to the client, which writes its note and sends; a throw sends nothing. */
  beforePurchase?: () => Promise<void>;
}

export type EventPrefix = "mining" | "siphon" | "contract" | "scout" | "construction" | "trade";

export const withWait = (task: ShipTask, waitingUntil: Date): ShipTask => ({ ...task, waitingUntil });
export const withPhase = (task: ShipTask, phase: TaskPhase): ShipTask => ({ ...task, phase, waitingUntil: null });

/** A task field a task cannot run without. Throwing here turns a corrupt row into a counted failure, not a silent stall. */
export function requireTarget<T>(value: T | null, what: string): T {
  if (value === null) throw new Error(`task is missing its ${what}`);
  return value;
}

/**
 * Where each waiting phase goes once its wait elapses. A phase absent here
 * (EXTRACT's cooldown) just clears the wait and re-dispatches the same phase.
 */
export const PHASE_AFTER_WAIT: Partial<Record<TaskPhase, TaskPhase>> = {
  TRAVEL_TO_ASTEROID: "SURVEY",
  SURVEY: "EXTRACT",
  TRAVEL_TO_MARKET: "SELL",
  SIPHON_TRAVEL: "SIPHON_EXTRACT",
  SIPHON_TRAVEL_TO_MARKET: "SIPHON_SELL",
  CONTRACT_TRAVEL_TO_SELL: "CONTRACT_SELL",
  CONTRACT_TRAVEL_TO_MARKET: "CONTRACT_PURCHASE",
  CONTRACT_TRAVEL_TO_DESTINATION: "CONTRACT_DELIVER",
  SCOUT_TRAVEL: "SCOUT_REFRESH",
  CONSTRUCTION_TRAVEL_TO_MARKET: "CONSTRUCTION_BUY",
  CONSTRUCTION_TRAVEL_TO_SITE: "CONSTRUCTION_SUPPLY",
  TRADE_TRAVEL_TO_BUY: "TRADE_BUY",
  TRADE_TRAVEL_TO_SELL: "TRADE_SELL",
};

/** The waypoint a travel phase is on its way to; null for a phase that is not travel. */
function travelTarget(task: ShipTask): string | null {
  switch (task.phase) {
    case "TRAVEL_TO_ASTEROID":
    case "SIPHON_TRAVEL":
    case "SCOUT_TRAVEL":
      return task.asteroidWaypoint;
    case "TRAVEL_TO_MARKET":
    case "SIPHON_TRAVEL_TO_MARKET":
    case "CONTRACT_TRAVEL_TO_SELL":
    case "CONTRACT_TRAVEL_TO_MARKET":
    case "CONSTRUCTION_TRAVEL_TO_MARKET":
    case "TRADE_TRAVEL_TO_BUY":
      return task.marketWaypoint;
    case "CONTRACT_TRAVEL_TO_DESTINATION":
    case "CONSTRUCTION_TRAVEL_TO_SITE":
    case "TRADE_TRAVEL_TO_SELL":
      return task.destinationWaypoint;
    default:
      return null;
  }
}

/**
 * Did the flight just waited for end at a stop on the way (meta#457)? Only a stored copy that knows the flight
 * (its route arrives no earlier than the wait) can say the ship is elsewhere; one that missed it advances as before.
 */
function landedAtStop({ task, ship }: TaskContext, waitedUntil: Date): boolean {
  const target = travelTarget(task);
  return target !== null && ship.nav.waypointSymbol !== target && new Date(ship.nav.route.arrival) >= waitedUntil;
}

/**
 * The wait check every task starts with: null while the wait is still pending
 * (nothing to do this tick), otherwise the phase transition the elapsed wait
 * unlocks. Resolving is this tick's one action.
 */
export function resolveWaitIfElapsed(ctx: TaskContext, prefix: EventPrefix): TickResult | null | undefined {
  const { task, clock } = ctx;
  if (task.waitingUntil === null) return undefined;
  if (clock.now() < task.waitingUntil) return null;
  // At a stop the phase stays, and the travel step flies on.
  const next = landedAtStop(ctx, task.waitingUntil) ? task.phase : (PHASE_AFTER_WAIT[task.phase] ?? task.phase);
  return {
    task: withPhase(task, next),
    event: `${prefix}_wait_resolved`,
    detail: { shipSymbol: task.shipSymbol, from: task.phase, to: next },
  };
}

/**
 * Distance and duration of a flight, straight from the game's own route record.
 * Returns null when the route doesn't carry coordinates or timestamps — every
 * caller treats that as "learned nothing", never as an error, because
 * calibration is a bonus and dispatch must not depend on it.
 */
export function measureFlight(route: NavRoute | undefined): { distance: number; hours: number } | null {
  const origin = route?.origin;
  const destination = route?.destination;
  if (route?.departureTime === undefined) return null;
  if (origin?.x === undefined || origin.y === undefined) return null;
  if (destination?.x === undefined || destination.y === undefined) return null;

  const distance = Math.hypot(destination.x - origin.x, destination.y - origin.y);
  const hours = (new Date(route.arrival).getTime() - new Date(route.departureTime).getTime()) / 3_600_000;
  if (!Number.isFinite(distance) || !Number.isFinite(hours) || distance <= 0 || hours <= 0) return null;
  return { distance, hours };
}

const finiteFromZero = (value: number | undefined): number | null =>
  value !== undefined && Number.isFinite(value) && value >= 0 ? value : null;

const nonEmpty = (value: string | undefined): string | null => (value === undefined || value === "" ? null : value);

/**
 * The stored row of a flight (meta#392). Every read of the answer is guarded: the ship has already flown, and a throw
 * here would lose the task save. Unlike `measureFlight`, a distance of 0 is kept.
 */
function flightRecord(
  ship: ShipSnapshot,
  destinationWaypoint: string,
  data: Awaited<ReturnType<GameClients["navigate"]>>["data"]
): FlightRecord {
  const { origin, destination, departureTime, arrival } = data.nav.route;
  const distance =
    origin?.x === undefined || origin.y === undefined || destination?.x === undefined || destination.y === undefined
      ? undefined
      : Math.hypot(destination.x - origin.x, destination.y - origin.y);
  const hours = departureTime === undefined ? undefined : (new Date(arrival).getTime() - new Date(departureTime).getTime()) / 3_600_000;
  return {
    shipSymbol: ship.symbol,
    frameSymbol: nonEmpty(ship.frame?.symbol),
    engineSymbol: nonEmpty(ship.engine?.symbol),
    flightMode: nonEmpty(data.nav.flightMode),
    originWaypoint: nonEmpty(origin?.symbol) ?? nonEmpty(ship.nav.waypointSymbol),
    destinationWaypoint,
    distance: finiteFromZero(distance),
    fuelConsumed: finiteFromZero(data.fuel?.consumed?.amount) ?? (ship.fuel.capacity === 0 ? 0 : null),
    hours: finiteFromZero(hours),
  };
}

/**
 * Does this ship fly refuel stops? Not without a tank, and only in CRUISE, where one fuel is one distance. Travel and
 * the guard before a purchase both judge by it.
 */
export const fliesStops = ({ fuel, nav }: ShipSnapshot): boolean => fuel.capacity !== 0 && (nav.flightMode ?? "CRUISE") === "CRUISE";

/**
 * The trip function for how this ship flies (meta#490), which the planner and the check before a purchase both judge by:
 * over refuel stops in CRUISE, else one straight flight a leg at that mode's fuel.
 */
export const tripOf = (ship: ShipSnapshot): typeof planTrip => (fliesStops(ship) ? planTrip : straightTrip(ship.nav.flightMode));

/** `tripOf` with a way out after the last target (meta#456), in this ship's flight mode (meta#545). */
export const tripOutOf = (ship: ShipSnapshot): typeof planTrip => (fliesStops(ship) ? planTripOut : straightTripOut(ship.nav.flightMode));

/**
 * The trip from where the ship is through `targets`: the check before a purchase. In CRUISE with the refuel stops it
 * takes (meta#457) and no exit asked for; in any other mode with a way out, for nothing there would refuel a ship on the
 * way (meta#545). Stored reads only: the system's waypoints, and the marketplaces' rows. No route throws, before any
 * game call; where a row could not be read it throws that read's error, so an outage is not blamed on the target.
 */
export async function plannedTrip({ ship, clients }: TaskContext, targets: string[]): Promise<TripPlan> {
  const waypoints = await clients.getSystemWaypoints(ship.nav.systemSymbol);
  const plan = (refuelPoints: ReadonlySet<string>): TripPlan | null =>
    tripOf(ship)(toRouteWaypoints(waypoints, refuelPoints), ship.nav.waypointSymbol, targets, ship.fuel.current, ship.fuel.capacity);
  const unread: UpstreamCallError[] = [];
  if (ship.fuel.capacity !== 0 && !fliesStops(ship)) {
    const rows = await storedRefuelPoints(clients, ship.nav.systemSymbol, waypoints, (err) => unread.push(err));
    const map = toRouteWaypoints(waypoints, rows.refuelPoints, rows.unread);
    const out = tripOutOf(ship)(map, ship.nav.waypointSymbol, targets, ship.fuel.current, ship.fuel.capacity);
    if (out !== null) return out;
    throw unread.at(0) ?? noRoute(ship, targets);
  }
  const direct = plan(new Set());
  if (direct !== null) return direct;
  if (fliesStops(ship)) {
    const { refuelPoints } = await storedRefuelPoints(clients, ship.nav.systemSymbol, waypoints, (err) => unread.push(err));
    const viaStops = plan(refuelPoints);
    if (viaStops !== null) return viaStops;
  }
  throw unread.at(0) ?? noRoute(ship, targets);
}

/** How often a ship that needs fuel asks a market that refused it (meta#634). Fixed, not a knob. */
const REFUEL_ASK_EVERY_MS = 60_000;
/** How long a market may refuse before such a ship goes to the operator (meta#634). Fixed, not a knob. */
const REFUEL_PATIENCE_MS = 10 * 60_000;

/** Whether the ship asked this minute already. */
const askedLately = ({ task, clock }: TaskContext): boolean =>
  task.refuelRefusedAt != null && clock.now().getTime() - task.refuelRefusedAt.getTime() < REFUEL_ASK_EVERY_MS;

/**
 * Since when the refusals count. A ship that did not ask for as long as the whole patience (paused, say) starts over:
 * nothing says the market refused meanwhile.
 */
function refusedSince({ task, clock }: TaskContext): Date {
  const { refuelRefusedSince: since, refuelRefusedAt: last } = task;
  return since != null && last != null && clock.now().getTime() - last.getTime() < REFUEL_PATIENCE_MS ? since : clock.now();
}

/** The task once fuel came, or the ship flew without: the next refusal starts over. */
const withoutRefusal = ({ refuelRefusedSince: _since, refuelRefusedAt: _at, ...task }: ShipTask): ShipTask => task;

/** The event of a refused refuel that is waited out. */
export const REFUEL_WAITING = "refuel_waiting";

/**
 * The market has refused a refuel for the whole patience (meta#634): the scheduler hands the ship to the operator. With
 * `flight` the fuel aboard did cover the way, and the game then failed to fly it: counted like any failure, and the
 * ship handed over where the game refuses that at the usual limit. `since` is kept with the failure.
 */
export class RefuelRefused extends Error {
  constructor(
    readonly refusal: UpstreamCallError,
    readonly waypoint: string,
    readonly since: Date,
    readonly flight?: UpstreamCallError
  ) {
    super(`refuel refused at ${waypoint}`);
  }
}

/** No route with what the ship can fly: stored data was read and says so. */
export class NoRouteError extends Error {}

const noRoute = (ship: ShipSnapshot, targets: string[]): NoRouteError =>
  new NoRouteError(`no route to ${targets.join(" then ")} with ${String(ship.fuel.current)} fuel aboard`);

/** A target that is reachable only without a way out, or not at all (meta#456). No game call was made. */
export class NoWayOutError extends Error {}

/** Whether a flight may go where the ship cannot leave again: never, or when there is no other way. */
type Exit = "required" | "preferred";

/**
 * The trip a travel step flies, with a way out after its last target (meta#456). `fallback` is the part of `targets`
 * planned where all of it has no trip (meta#465). With `exit` "preferred" both are then tried without an exit, as
 * assigned contracts and a sale go on. Errors as in `plannedTrip`.
 */
async function tripOnward(
  { ship, clients }: TaskContext,
  targets: string[],
  fallback: string[],
  exit: Exit,
  without?: string
): Promise<TripPlan> {
  const waypoints = await clients.getSystemWaypoints(ship.nav.systemSymbol);
  const unread: UpstreamCallError[] = [];
  const rows = await storedRefuelPoints(clients, ship.nav.systemSymbol, waypoints, (err) => unread.push(err));
  const refuelPoints = new Set(rows.refuelPoints);
  if (without !== undefined) refuelPoints.delete(without);
  const map = toRouteWaypoints(waypoints, refuelPoints, rows.unread);
  const attempts = exit === "required" ? [tripOutOf(ship)] : [tripOutOf(ship), tripOf(ship)];
  for (const attempt of attempts) {
    for (const through of [targets, fallback]) {
      const trip = attempt(map, ship.nav.waypointSymbol, through, ship.fuel.current, ship.fuel.capacity);
      if (trip !== null) return trip;
    }
  }
  const failed = noRoute(ship, targets);
  throw unread.at(0) ?? (exit === "required" ? new NoWayOutError(`${failed.message} that leaves a way out`) : failed);
}

/**
 * What a refused refuel leads to: the next hop where the fuel aboard still covers the way the ship's work needs, its way
 * out included (`tripOnward`, with no fuel from here), refuel stops further on included. Null where it does not
 * (`waitForFuel`). Any other failure throws.
 */
async function afterRefusedRefuel(ctx: TaskContext, targets: string[], fallback: string[], exit: Exit, err: unknown): Promise<string | null> {
  if (!(err instanceof UpstreamCallError) || err.kind !== "rejected") throw err;
  const { ship } = ctx;
  const here = ship.nav.waypointSymbol;
  try {
    const trip = await tripOnward(ctx, targets, fallback, exit, here);
    if (trip.fuelNeeded <= ship.fuel.current) return trip.nextHop ?? targets[0];
  } catch (noWay) {
    if (!(noWay instanceof NoRouteError || noWay instanceof NoWayOutError)) throw noWay;
  }
  return null;
}

/** The ship stays docked and asks again in a minute; once the patience is over, `RefuelRefused`. */
function waitForFuel(ctx: TaskContext, err: UpstreamCallError): TickResult {
  const { task, ship, clock } = ctx;
  const here = ship.nav.waypointSymbol;
  const since = refusedSince(ctx);
  if (clock.now().getTime() - since.getTime() >= REFUEL_PATIENCE_MS) throw new RefuelRefused(err, here, since);
  return {
    task: { ...task, refuelRefusedSince: since, refuelRefusedAt: clock.now() },
    event: REFUEL_WAITING,
    detail: { shipSymbol: task.shipSymbol, waypoint: here, request: logFailure(REFUEL_WAITING, err) },
    keepsFailures: true,
  };
}

/** Standing at `waypoint`, not on the way there or from it. */
export const isAt = ({ nav }: ShipSnapshot, waypoint: string | null): boolean => nav.waypointSymbol === waypoint && nav.status !== "IN_TRANSIT";

/**
 * Moves the ship toward `destination` one action at a time: orbit if docked, then navigate, then wait for arrival.
 * A destination further than the fuel reaches is flown in hops over refuel points (meta#457), one action at a time
 * too: dock, refuel, orbit, navigate to the next one. `onward` is where the ship goes after this flight, so the stops
 * leave it able to; `needed` is the part of it that must be flyable, where all of it is not (meta#465). `exit` says whether the
 * ship must be able to leave again (meta#456), `refusedExit` the same once a refuel was refused (meta#634). Only CRUISE plans stops; in every mode the ship refuels here first where
 * the trip needs more than is aboard (meta#545).
 * Null while the ship is in flight to somewhere other than `destination`: nothing to do until it lands.
 */
export async function travelTo(
  ctx: TaskContext,
  destination: string,
  arrivedPhase: TaskPhase,
  prefix: EventPrefix,
  { onward = [], needed = onward, exit = "preferred", refusedExit = exit }: { onward?: string[]; needed?: string[]; exit?: Exit; refusedExit?: Exit } = {}
): Promise<TickResult | null> {
  const { task, ship, clients, clock} = ctx;
  if (isAt(ship, destination)) {
    return {
      task: withPhase(task, arrivedPhase),
      event: `${prefix}_arrived`,
      detail: { shipSymbol: task.shipSymbol, waypoint: destination },
    };
  }
  if (ship.nav.status === "IN_TRANSIT" && ship.nav.waypointSymbol !== destination) {
    // Flying somewhere else (a task given to a ship the operator left in flight, meta#191): a wait would move the
    // phase on at the wrong waypoint. Do nothing until it lands; then the branches below send it on.
    return null;
  }
  if (ship.nav.status === "IN_TRANSIT") {
    // Resuming after a restart mid-transit: pick the wait back up from the ship's own ETA.
    return {
      task: withWait(task, new Date(ship.nav.route.arrival)),
      event: `${prefix}_travel_resumed`,
      detail: { shipSymbol: task.shipSymbol, arrival: ship.nav.route.arrival },
    };
  }
  let hop = destination;
  let refusal: UpstreamCallError | undefined;
  if (ship.fuel.capacity !== 0) {
    const trip = await tripOnward(ctx, [destination, ...onward], [destination, ...needed], exit);
    hop = trip.nextHop ?? destination;
    if (trip.fuelNeeded > ship.fuel.current) {
      if (askedLately(ctx)) return null;
      const docking = await dockIfNeeded(ctx, prefix);
      // A dock before a refuel flies nowhere: it must not clear the count of a flight refused after one (meta#634).
      if (docking !== null) return task.failureCount + task.unrelatedFailureCount > 0 ? { ...docking, keepsFailures: true } : docking;
      try {
        return await refuelShip(ctx, prefix);
      } catch (err) {
        const covered = await afterRefusedRefuel(ctx, [destination, ...onward], [destination, ...needed], refusedExit, err);
        if (covered === null) return waitForFuel(ctx, err as UpstreamCallError);
        hop = covered;
        refusal = err as UpstreamCallError;
      }
    }
  }
  /** After a refused refuel, a refusal of the way on ends the same way (meta#634). */
  const onTheWay = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (err) {
      if (refusal === undefined || !(err instanceof UpstreamCallError)) throw err;
      throw new RefuelRefused(refusal, ship.nav.waypointSymbol, refusedSince(ctx), err);
    }
  };
  if (ship.nav.status === "DOCKED") {
    await onTheWay(() => clients.orbit(task.shipSymbol));
    // After a refused refuel the flight follows at once: a tick later the trip would ask for the fuel again (meta#634).
    if (refusal === undefined) return { task, event: `${prefix}_orbit`, detail: { shipSymbol: task.shipSymbol } };
  }
  const res = await onTheWay(() => clients.navigate(task.shipSymbol, hop));
  const flight = measureFlight(res.data.nav.route);

  // A cycle's clock starts at its first real movement, not at assignment — a
  // ship that sat idle waiting for a planner decision shouldn't have that wait
  // charged against the target it eventually flew to.
  return {
    task: withWait(
      {
        ...withoutRefusal(task),
        cycleStartedAt: task.cycleStartedAt ?? clock.now(),
        cycleTravelDistance: task.cycleTravelDistance + (flight?.distance ?? 0),
      },
      new Date(res.data.nav.route.arrival)
    ),
    event: `${prefix}_navigate`,
    detail: {
      shipSymbol: task.shipSymbol,
      destination: hop,
      ...(hop !== destination ? { finalDestination: destination } : {}),
      arrival: res.data.nav.route.arrival,
      ...(flight !== null ? { distance: flight.distance, hours: flight.hours } : {}),
    },
    ...(flight !== null ? { observations: { travel: flight } } : {}),
    flight: flightRecord(ship, hop, res.data),
  };
}

/** Docks the ship as this tick's action, or returns null when it already is docked. */
export async function dockIfNeeded(ctx: TaskContext, prefix: EventPrefix): Promise<TickResult | null> {
  const { task, ship, clients} = ctx;
  if (ship.nav.status === "DOCKED") return null;
  await clients.dock(task.shipSymbol);
  return { task, event: `${prefix}_dock`, detail: { shipSymbol: task.shipSymbol } };
}

export const hasPrices = (market: MarketData): boolean => (market.tradeGoods?.length ?? 0) > 0;

/** How old stored prices may be for a docked ship to take them: the age the services serve a stored market at. */
const MARKET_FRESH_MS = 60_000;

/** A read time more than that ahead of this clock is not one, as market-service has it. */
export const isFresh = ({ readAt }: MarketData, now: Date): boolean => Math.abs(now.getTime() - Date.parse(readAt ?? "")) < MARKET_FRESH_MS;

/**
 * The market read of a ship docked to price `waypoint`: at most one live read. An answer without prices leaves the
 * stored ones and their `readAt` (meta#480), so only `readAt` says they were just read: the stored market (no game
 * call) serves where it has prices read less than 60 s ago, else the read is forced (meta#460).
 */
export async function readMarketHere({ clients, clock }: TaskContext, waypoint: string): Promise<MarketData> {
  let stored: MarketData | null = null;
  try {
    stored = await clients.getStoredMarket(waypoint);
  } catch (err) {
    if (!(err instanceof UpstreamCallError)) throw err;
  }
  if (stored !== null && hasPrices(stored) && isFresh(stored, clock.now())) return stored;
  return clients.getFreshMarket(waypoint);
}

/** A probe's tank is 0 of 0, full by this test, so it is never refuelled (meta#198). */
export const tankIsFull = ({ fuel }: ShipSnapshot): boolean => fuel.current >= fuel.capacity;

/**
 * Tops the tank up as this tick's action, or returns null when it's already
 * full or the market here does not sell FUEL (meta#394). The sell leg and the
 * procurement market are where a ship tops up, so it is not handed back to the
 * planner too dry to reach anything.
 *
 * A failed stored read throws, so the ship stays on its step and asks again:
 * going on would fly off dry from a market that may well sell FUEL.
 *
 * A refused refuel does not hold the step up (meta#634). A stop that spends on goods names where they go (`goal`):
 * nothing is bought that the fuel aboard cannot fly there, and on to fuel where `exit` says so; there the ship waits
 * (`REFUEL_WAITING`, then "waiting": nothing to do this tick). `refused` tells the caller that no fuel came from here.
 */
export async function refuelIfNeeded(ctx: TaskContext, prefix: EventPrefix): Promise<TickResult | null>;
export async function refuelIfNeeded(
  ctx: TaskContext,
  prefix: EventPrefix,
  goal: { waypoint: string; exit: Exit; refused?: () => void }
): Promise<TickResult | "waiting" | null>;
export async function refuelIfNeeded(
  ctx: TaskContext,
  prefix: EventPrefix,
  goal?: { waypoint: string; exit: Exit; refused?: () => void }
): Promise<TickResult | "waiting" | null> {
  const { ship, clients } = ctx;
  if (tankIsFull(ship)) return null;
  if (!sellsFuel(await clients.getStoredMarket(ship.nav.waypointSymbol))) return null;
  if (goal !== undefined && askedLately(ctx)) return "waiting";
  try {
    return await refuelShip(ctx, prefix);
  } catch (err) {
    if (!(err instanceof UpstreamCallError) || err.kind !== "rejected") throw err;
    if (goal !== undefined) {
      if ((await afterRefusedRefuel(ctx, [goal.waypoint], [goal.waypoint], goal.exit, err)) === null) return waitForFuel(ctx, err);
      goal.refused?.();
    }
    return null;
  }
}

/**
 * The refuel itself, for a caller that already knows FUEL is sold here.
 *
 * The purchase itself is the fuel-cost observation: price and market units
 * bought are recorded as they are, so the cost of fuel is measured directly
 * rather than inferred from how far the ship happened to fly.
 */
export async function refuelShip(ctx: TaskContext, prefix: EventPrefix): Promise<TickResult> {
  const { task, clients } = ctx;
  const res = await clients.refuel(task.shipSymbol);
  const transaction = res?.data?.transaction;
  const units = transaction?.units;
  const fuelCredits = transaction?.totalPrice;
  const measurable =
    typeof units === "number" && Number.isFinite(units) && units > 0 && typeof fuelCredits === "number" && Number.isFinite(fuelCredits);
  return {
    task: withoutRefusal(task),
    event: `${prefix}_refuel`,
    detail: { shipSymbol: task.shipSymbol, ...(measurable ? { fuelUnits: units, fuelCredits } : {}) },
    ...(measurable ? { observations: { refuel: { distance: units, fuelCredits } } } : {}),
  };
}

/**
 * Back to `travelPhase` when the ship is not at the waypoint its step is for, or null when it is. For a step that
 * still has something to do there, after its dock. A copy that missed a hop's navigate answer ends that flight's wait
 * in the next phase with the ship at the stop (meta#457); the dock repairs its `nav`, not its fuel, which still reads
 * as before the hop. So where FUEL is sold this tick refuels too, however full the tank looks: the refuel's answer is
 * what writes the fuel into the copy. A game that refuses it (the tank was full) does not keep the ship here.
 */
export async function backToTravel(
  ctx: TaskContext,
  target: string | null,
  travelPhase: TaskPhase,
  prefix: EventPrefix
): Promise<TickResult | null> {
  const { task, ship, clients } = ctx;
  if (target === null || ship.nav.waypointSymbol === target) return null;
  const back: TickResult = {
    task: withPhase(task, travelPhase),
    event: `${prefix}_not_at_target`,
    detail: { shipSymbol: task.shipSymbol, waypoint: ship.nav.waypointSymbol, target },
  };
  if (ship.fuel.capacity === 0 || !sellsFuel(await clients.getStoredMarket(ship.nav.waypointSymbol))) return back;
  try {
    const { detail, observations } = await refuelShip(ctx, prefix);
    return { ...back, task: withoutRefusal(back.task), detail: { ...back.detail, ...detail }, observations };
  } catch (err) {
    if (err instanceof UpstreamCallError && err.kind === "rejected") return back;
    throw err;
  }
}
