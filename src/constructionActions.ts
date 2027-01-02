/**
 * @file The words of the construction routine (meta#589): its two places and two actions. Everything about the site, the
 * other members and the money comes from stored data through `ConstructionGuard`; no step costs an extra game call.
 */

import { quoteAt } from "./contractActions";
import { UpstreamCallError } from "./gameClients";
import { storedRefuelPoints } from "./refuelPoints";
import { toRouteWaypoints } from "./routeCost";
import type { Outcome, Place, RoutineContext } from "./routine";
import { idleTask, type ShipTask } from "./shipTaskRepo";
import type { TickResult } from "./taskFsm";
import { backToTravel, dockIfNeeded, refuelIfNeeded, requireTarget, tripOutOf, withPhase } from "./taskFsm";
import { batchUnits } from "./tradeBatch";
import { heldOf } from "./tradeNote";

/** What the stored data says about the task's site and material. */
export interface SiteFacts {
  /** False where nobody has read the site: then there are no numbers and nothing is bought. */
  read: boolean;
  complete: boolean;
  /** Units of the material the site still needs, by the highest count known. */
  remaining: number;
  /** The site refused the material, or a supply of it may be missing from the numbers: none is bought until it is read. */
  blocked: boolean;
  /** The operator's number is lower than the ships at work, and this one is among those that leave. */
  excess: boolean;
}

export interface ConstructionGuard {
  facts(): Promise<SiteFacts>;
  /**
   * Takes up to `want` units (those aboard included) for this ship, leaving what the other ships of the site have taken
   * to them, and keeps the price for the money still to spend. The units taken.
   */
  reserve(want: number, price: number): Promise<number>;
  /** The money the other ships of the fleet have yet to spend. */
  committed(): Promise<number>;
  /** The site refused a supply of this ship: counted on its task, before the step fails. */
  countRefusal(): Promise<void>;
  /** The site refused the material. */
  block(): Promise<void>;
}

type Ctx = RoutineContext<"construction">;

export type ReleaseReason =
  | "site-complete"
  | "material-complete"
  | "number-lowered"
  | "nothing-to-bring"
  | "reserve-floor"
  | "out-of-range"
  | "refused"
  | "pinned";

const stay = (result: TickResult): Outcome => ({ result, finished: false });
const done = (result: TickResult): Outcome => ({ result, finished: true });

const good = (task: ShipTask): string => requireTarget(task.tradeSymbol, "tradeSymbol");
const site = (task: ShipTask): string => requireTarget(task.destinationWaypoint, "destinationWaypoint");
const held = ({ ship, task }: Ctx): number => heldOf(ship, good(task));

/**
 * The ship leaves the site. With an empty hold it goes back to the planner. With material aboard it goes to the operator
 * (O2), who sells, jettisons or keeps it: nothing else sells it meanwhile, and after he gives the ship back it is
 * ordinary cargo.
 */
export const release = (ctx: Ctx, reason: ReleaseReason, aboard = held(ctx)): TickResult => {
  const { task } = ctx;
  const of = { shipSymbol: task.shipSymbol, waypoint: site(task) };
  if (aboard === 0) return { task: idleTask(task), event: "construction_released", detail: { ...of, reason } };
  return {
    task: idleTask(task),
    event: "construction_leftover",
    detail: { ...of, tradeSymbol: good(task), units: aboard, reason },
    handOver: "construction_leftover",
  };
};

/**
 * Why the ship has no reason to go on, or null. A finished site or material releases it with whatever it holds (O2). A
 * lowered number or a blocked material releases an empty ship only: goods aboard are delivered first (O1).
 */
export async function releaseReason(ctx: Ctx): Promise<ReleaseReason | null> {
  const facts = await ctx.construction.facts();
  const aboard = held(ctx);
  // The supply step with nothing aboard ends its cycle by itself (a supply whose answer was lost).
  if (ctx.task.phase === "CONSTRUCTION_SUPPLY" && aboard === 0) return null;
  if (facts.complete) return "site-complete";
  if (facts.read && facts.remaining <= 0) return "material-complete";
  if (aboard > 0) return null;
  if (facts.excess) return "number-lowered";
  return facts.blocked ? "nothing-to-bring" : null;
}

export function constructionSeller({ task }: Ctx): Place {
  const destination = site(task);
  const waypoint = requireTarget(task.marketWaypoint, "marketWaypoint");
  return { waypoint, onward: [destination], needed: [destination], refusedExit: "required" };
}

export const constructionSite = ({ task }: Ctx): Place => ({ waypoint: site(task) });

/** The task away from the seller: the next purchase starts with a fresh read. The price paid stays with the cycle. */
const leftTheSeller = ({ stopReadAt: _readAt, stopReads: _reads, stopSeenAt: _seenAt, ...task }: ShipTask): ShipTask => task;

/** Nothing more is bought: what is aboard goes to the site, and with nothing aboard the ship is released. */
function noMore(ctx: Ctx, reason: ReleaseReason): Outcome {
  if (held(ctx) === 0) return stay(release(ctx, reason));
  return done({
    // What it leaves without is another ship's to bring.
    task: { ...leftTheSeller(ctx.task), constructionUnits: held(ctx) },
    event: "construction_purchase_skipped",
    detail: { shipSymbol: ctx.task.shipSymbol, reason },
  });
}

/**
 * Whether the ship can fly from the seller to the site and leave it again, in its own flight mode. `dry`: the seller
 * refused the refuel, so no fuel is counted there (meta#634). Stored reads only.
 */
async function canReachAndLeave({ ship, clients, task }: Ctx, dry: boolean): Promise<boolean> {
  if (ship.fuel.capacity === 0) return true;
  const system = ship.nav.systemSymbol;
  const waypoints = await clients.getSystemWaypoints(system);
  const unread: UpstreamCallError[] = [];
  const rows = await storedRefuelPoints(clients, system, waypoints, (err) => unread.push(err));
  const refuelPoints = new Set(rows.refuelPoints);
  if (dry) refuelPoints.delete(ship.nav.waypointSymbol);
  const map = toRouteWaypoints(waypoints, refuelPoints, rows.unread);
  if (tripOutOf(ship)(map, ship.nav.waypointSymbol, [site(task)], ship.fuel.current, ship.fuel.capacity) !== null) return true;
  // A row that could not be read may have been the way: ask again rather than blame the site.
  const failed = unread.at(0);
  if (failed !== undefined) throw failed;
  return false;
}

export async function buyMaterial(ctx: Ctx): Promise<Outcome> {
  const { task, ship, clients, construction } = ctx;
  const tradeSymbol = good(task);
  const aboard = held(ctx);
  // A confirmed cycle buys once (meta#484): nothing aboard means the outcome is unknown, and nothing is sent.
  if (ctx.alreadySent === true) {
    if (aboard === 0) throw new UpstreamCallError("the outcome of this cycle's purchase is unknown; it is not sent again", "unavailable");
    return noMore(ctx, "nothing-to-bring");
  }
  const facts = await construction.facts();
  if (facts.excess) return noMore(ctx, "number-lowered");
  if (!facts.read || facts.blocked) return noMore(ctx, "nothing-to-bring");

  const docking = await dockIfNeeded(ctx, "construction");
  if (docking !== null) return stay(docking);
  const seller = requireTarget(task.marketWaypoint, "marketWaypoint");
  const elsewhere = await backToTravel(ctx, seller, "CONSTRUCTION_TRAVEL_TO_MARKET", "construction");
  if (elsewhere !== null) return stay({ ...elsewhere, task: leftTheSeller(elsewhere.task) });
  let dry = false;
  // Goods aboard are still delivered where the site is in reach at all; only an empty ship must also get away.
  const refuel = await refuelIfNeeded(ctx, "construction", {
    waypoint: site(task),
    exit: aboard > 0 ? "preferred" : "required",
    refused: () => (dry = true),
  });
  if (refuel === "waiting") return null;
  if (refuel !== null) return stay(refuel);

  const room = ship.cargo.capacity - ship.cargo.units;
  if (room <= 0 || facts.remaining <= aboard) return noMore(ctx, "nothing-to-bring");
  if (!(await canReachAndLeave(ctx, dry))) return noMore(ctx, "out-of-range");

  // No price or no trade volume: the floor cannot be checked, nothing is bought.
  const quote = await quoteAt(ctx, seller, tradeSymbol);
  // meta#607: no read left and nothing recent. What is aboard goes to the site; with nothing aboard the ship waits.
  if (quote === null) {
    if (aboard > 0) return noMore(ctx, "nothing-to-bring");
    throw new UpstreamCallError(`the price at ${seller} is too old to buy on`, "unavailable");
  }
  if (quote.price === null || quote.volume === null) return noMore(ctx, "nothing-to-bring");
  const price = Math.max(quote.price, task.paidUnitPrice ?? 0);
  const units = (await construction.reserve(aboard + room, price)) - aboard;
  if (units <= 0) return noMore(ctx, "nothing-to-bring");

  // meta#589: only the reserve floor limits the spending, counting what the other ships have yet to spend.
  const floor = (await ctx.reserveFloor?.()) ?? 0;
  const money = (await clients.getAgent()).credits - (await construction.committed()) - floor;
  // A full batch or none: all the market sells in one purchase, or all this load still takes. Smaller ones would be one
  // purchase after another as money trickles in.
  const batch = batchUnits(units, quote.volume);
  if (batch * price > money) return noMore(ctx, "reserve-floor");

  await ctx.beforePurchase?.();
  const more = batch < units;
  let res: Awaited<ReturnType<typeof clients.purchase>>;
  try {
    res = await clients.purchase(task.shipSymbol, tradeSymbol, batch, { price, more });
  } catch (err) {
    // Refused a second time, halfway through the load: bring what is aboard.
    if (err instanceof UpstreamCallError && err.kind === "rejected" && task.failureCount > 0 && aboard > 0) return noMore(ctx, "refused");
    throw err;
  }
  const { totalPrice } = res.data.transaction;
  const bought: ShipTask = {
    ...quote.task,
    stopSeenAt: ctx.clock.now(),
    constructionUnits: aboard + units,
    constructionPrice: price,
    prevUnitPrice: task.paidUnitPrice ?? null,
    paidUnitPrice: totalPrice / batch,
  };
  const result: TickResult = {
    task: more ? bought : leftTheSeller(bought),
    event: "construction_purchase",
    detail: { shipSymbol: task.shipSymbol, waypoint: seller, tradeSymbol, units: batch, totalPrice },
    ...(more ? { moreToBuy: true } : {}),
  };
  return more ? stay(result) : done(result);
}

/** How often a supply is sent before it counts as refused: answered 404, and refused otherwise. */
const SUPPLY_404_TRIES = 5;
const SUPPLY_REFUSED_TRIES = 2;

export async function supplySite(ctx: Ctx): Promise<Outcome> {
  const { task, clients, construction } = ctx;
  const tradeSymbol = good(task);
  const waypoint = site(task);
  const aboard = held(ctx);
  const facts = await construction.facts();
  /** The cycle is over: why the ship leaves the site now, or null where it stays its member. */
  const leaves: ReleaseReason | null = facts.excess ? "number-lowered" : task.pinnedKind !== null ? "pinned" : null;

  // Nothing aboard: a supply whose answer was lost and that the hold has since shown (or a hand took the goods).
  if (aboard === 0) {
    if (leaves !== null) return stay(release(ctx, leaves));
    return done({ task, event: "construction_cycle_done", detail: { shipSymbol: task.shipSymbol, waypoint, tradeSymbol } });
  }
  const docking = await dockIfNeeded(ctx, "construction");
  if (docking !== null) return stay(docking);
  const elsewhere = await backToTravel(ctx, waypoint, "CONSTRUCTION_TRAVEL_TO_SITE", "construction");
  if (elsewhere !== null) return stay(elsewhere);

  // Never more than the site is known to need; where nobody read it, what is aboard.
  const units = facts.read ? Math.min(aboard, facts.remaining) : aboard;
  let answer: Awaited<ReturnType<typeof clients.supplyConstruction>>;
  try {
    answer = await clients.supplyConstruction(task.shipSymbol, waypoint, tradeSymbol, units);
  } catch (err) {
    // Refused twice: the site does not take it, whatever its stored numbers say. A 404 is also what a deploy under way
    // answers, so it takes five. A lowered number changes nothing here: deliver first, then release.
    if (!(err instanceof UpstreamCallError)) throw err;
    const missing = err.status === 404;
    if (err.kind !== "rejected" && !missing) throw err;
    // Only refusals of this supply count, whatever else failed in between.
    if ((task.constructionRefusals ?? 0) + 1 < (missing ? SUPPLY_404_TRIES : SUPPLY_REFUSED_TRIES)) {
      await construction.countRefusal();
      throw err;
    }
    await construction.block();
    return stay({ ...release(ctx, "refused"), also: { event: "construction_supply_refused", detail: { shipSymbol: task.shipSymbol, waypoint, tradeSymbol } } });
  }
  const { materials } = answer.data.construction;
  const material = materials.find((m) => m.tradeSymbol === tradeSymbol);
  const left = aboard - units;
  const result: TickResult = {
    task: { ...withPhase(task, "CONSTRUCTION_SUPPLY"), constructionUnits: left, constructionRefusals: 0 },
    event: "construction_supplied",
    detail: { shipSymbol: task.shipSymbol, waypoint, tradeSymbol, units, fulfilled: material?.fulfilled, required: material?.required },
    supplied: { waypoint, materials },
  };
  // Goods the site did not need: the next step releases the ship with them.
  if (left > 0) return stay(result);
  if (leaves === null) return done(result);
  return stay({
    ...result,
    task: idleTask(task),
    finished: true,
    also: { event: "construction_released", detail: { shipSymbol: task.shipSymbol, waypoint, reason: leaves } },
  });
}
