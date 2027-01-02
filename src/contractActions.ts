import { decideHandWork } from "./contractHandWork";
import type { ContractRecord } from "./contractRepo";
import { logFailure } from "./failureDetail";
import { batchUnits, tradeVolumeOf } from "./tradeBatch";
import { goneContract } from "./goneContract";
import { selectMarket, sellGoods, type MiningContext } from "./miningActions";
import { UpstreamCallError, type Contract, type MarketData, type ShipSnapshot } from "./gameClients";
import type { Outcome, Place, RoutineContext } from "./routine";
import { deliverySeconds, isHalfBought, restFigures, resultAt, type Judging, type RestFigures } from "./contractFigures";
import { toRouteWaypoints } from "./routeCost";
import { storedRefuelPoints } from "./refuelPoints";
import type { ShipTask } from "./shipTaskRepo";
import { breachesReserveFloor, contractHold, roundTrips, tripsFor } from "./scoring";
import type { PurchaseGuard, TaskContext, TickResult } from "./taskFsm";
import { backToTravel, dockIfNeeded, NoRouteError, plannedTrip, REFUEL_WAITING, refuelIfNeeded, requireTarget, travelTo, withPhase } from "./taskFsm";

/**
 * The words of the contract routine (meta#447): its places, its actions and its condition, for the interpreter in
 * `routine.ts`. Only the first deliverable of a contract is worked, up to cargo capacity per round trip.
 */

type ContractContext = RoutineContext<"contract">;

const stay = (result: TickResult): Outcome => ({ result, finished: false });
const done = (result: TickResult): Outcome => ({ result, finished: true });

export const allDelivered = (unitsDelivered: number, contract: ContractRecord): boolean =>
  unitsDelivered >= contract.unitsRequired;

const heldUnits = (ctx: ContractContext, tradeSymbol: string): number =>
  ctx.ship.cargo.inventory.find((i) => i.symbol === tradeSymbol)?.units ?? 0;

/**
 * The loads still to buy after this delivery (meta#465): the delivery leg plans the refuel stops for all of them, so a
 * ship does not leave the last refuel point with only one trip's fuel.
 */
function loadsToBuy(ctx: ContractContext, contract: ContractRecord): number {
  const left = contract.unitsRequired - ctx.task.unitsDelivered - heldUnits(ctx, contract.tradeSymbol);
  return left <= 0 ? 0 : tripsFor(left, contractHold(ctx.ship.cargo, contract.tradeSymbol));
}

/** The goods aboard that are not the contract's: sold before anything is bought (meta#452). The contract's good is kept. */
export const otherGoods = (ship: ShipSnapshot, tradeSymbol: string) =>
  ship.cargo.inventory.filter((i) => i.symbol !== tradeSymbol && i.units > 0);

const othersOf = ({ ship, contract }: ContractContext) => otherGoods(ship, contract.tradeSymbol);

export const noOtherGoods = (ctx: ContractContext): boolean => othersOf(ctx).length === 0;

/** Room to buy into, or goods to deliver that make some: the contract can be worked with the cargo kept. */
const canWork = (ctx: ContractContext): boolean =>
  ctx.ship.cargo.units < ctx.ship.cargo.capacity || heldUnits(ctx, ctx.contract.tradeSymbol) > 0;

/** Selling is over: on to the market leg, the procurement market back in the task. */
const pastSelling = ({ task, contract }: ContractContext): TickResult => ({
  task: { ...withPhase(task, "CONTRACT_TRAVEL_TO_MARKET"), marketWaypoint: contract.procurementMarket },
  event: "contract_sell_done",
  detail: { shipSymbol: task.shipSymbol, contractId: contract.contractId },
});

/** On to the market leg with the other goods still aboard. */
const keepCargo = (ctx: ContractContext, request?: string): TickResult => ({
  ...pastSelling(ctx),
  event: "contract_cargo_kept",
  detail: {
    shipSymbol: ctx.task.shipSymbol,
    contractId: ctx.contract.contractId,
    goods: othersOf(ctx).map((i) => i.symbol),
    ...(request === undefined ? {} : { request }),
  },
});

/** A sale failing for a passing reason is tried this often before the cargo is kept (meta#452). Fixed, not a knob. */
const SALE_TRIES = 3;

/**
 * A selling step must not cost a contract that can be worked without it: its failure goes on with the cargo kept. Not
 * a `denied` one, which says nothing about the sale and is the scheduler's to count, and not a passing one (no refusal
 * of the game) before the last try: the scheduler counts that one too, and keeping the cargo at once would leave the
 * ship carrying it for the whole contract.
 */
async function sellingOrKeeping<T>(ctx: ContractContext, step: () => Promise<T>, kept: (result: TickResult) => T): Promise<T> {
  try {
    return await step();
  } catch (err) {
    const failedSale = err instanceof NoRouteError || (err instanceof UpstreamCallError && err.kind !== "denied");
    if (!failedSale || !canWork(ctx)) throw err;
    const passing = err instanceof UpstreamCallError && (err.kind === "unavailable" || err.kind === "credentials");
    if (passing && ctx.task.unrelatedFailureCount + 1 < SALE_TRIES) throw err;
    return kept(keepCargo(ctx, logFailure("contract_sell_error", err)));
  }
}

/**
 * Mining's choice of market, for any of the other goods, but only one the ship can leave again. With no buyer for any
 * of them the ship works with the room it has; without room the contract goes back, and nothing is jettisoned.
 */
async function selectContractBuyer(ctx: ContractContext): Promise<TickResult> {
  const { task, contract } = ctx;
  const goods = othersOf(ctx).map((i) => i.symbol);
  const exit = contract.procurementMarket ?? contract.destinationWaypoint;
  const picked = await selectMarket(ctx as MiningContext, goods, "contract", exit);
  if (picked.stalled !== true) return picked;
  if (canWork(ctx)) return keepCargo(ctx);
  const detail = { shipSymbol: task.shipSymbol, contractId: contract.contractId, goods };
  return { task, event: "contract_cargo_unsellable", detail, giveBack: true, unsellable: true };
}

/** The market the other goods are sold at, or, while the task has none, a tick that picks one. */
export function contractBuyer(ctx: ContractContext): Place {
  if (noOtherGoods(ctx)) return { waypoint: null, leg: () => Promise.resolve(pastSelling(ctx)) };
  const { marketWaypoint } = ctx.task;
  const orKeep = (step: () => Promise<TickResult | null>) => sellingOrKeeping(ctx, step, (kept) => kept);
  if (marketWaypoint === null) return { waypoint: null, leg: () => orKeep(() => selectContractBuyer(ctx)) };
  return { waypoint: marketWaypoint, leg: (arrivedPhase) => orKeep(() => travelTo(ctx, marketWaypoint, arrivedPhase, "contract")) };
}

export async function sellOthers(ctx: ContractContext): Promise<Outcome> {
  if (noOtherGoods(ctx)) return done(pastSelling(ctx));
  return sellingOrKeeping(
    ctx,
    async () => {
      const docking = await dockIfNeeded(ctx, "contract");
      if (docking !== null) return stay(docking);
      const sale = await sellGoods(ctx, "contract", othersOf(ctx), "CONTRACT_TRAVEL_TO_SELL");
      // A market that shows no prices cannot be judged: waiting is for a ship that has nothing else to do.
      return sale?.result.stalled === true && canWork(ctx) ? stay(keepCargo(ctx)) : sale;
    },
    stay
  );
}

/** The market leg passes the delivery point, and the later trips, as onward targets (meta#457). */
export function contractMarket({ task, ship, contract }: ContractContext): Place {
  const market = requireTarget(contract.procurementMarket, "procurementMarket");
  const destination = contract.destinationWaypoint;
  // What is aboard takes room in the first load, so it saves no trip here: the planner counts the same.
  const trips = tripsFor(contract.unitsRequired - task.unitsDelivered, contractHold(ship.cargo, contract.tradeSymbol));
  return { waypoint: market, onward: roundTrips(market, destination, trips).slice(1), needed: [destination] };
}

export function contractDestination(ctx: ContractContext): Place {
  const { procurementMarket, destinationWaypoint } = ctx.contract;
  const onward =
    procurementMarket === null ? [] : roundTrips(procurementMarket, destinationWaypoint, loadsToBuy(ctx, ctx.contract));
  return { waypoint: destinationWaypoint, onward, needed: [] };
}

/** The load is bought no further (meta#472): what is aboard is delivered. */
const goOnWithWhatIsAboard = ({ task, contract }: ContractContext, reason: string): Outcome =>
  done({
    task: { ...task, tradeSymbol: contract.tradeSymbol },
    event: "contract_purchase_skipped",
    detail: { shipSymbol: task.shipSymbol, reason },
  });

/**
 * A confirmed cycle buys once (meta#484): with its purchase sent and the row not moved on, goods that did arrive are
 * delivered. None aboard: nothing at all is sent, and the failure is counted on the slow budget (`unavailable`). An
 * unclear answer does not get here before its note is settled (meta#606).
 */
function afterUnknownPurchase(ctx: ContractContext): Outcome {
  if (heldUnits(ctx, ctx.contract.tradeSymbol) === 0) {
    throw new UpstreamCallError("the outcome of this cycle's purchase is unknown; it is not sent again", "unavailable");
  }
  return goOnWithWhatIsAboard(ctx, "this cycle already sent its purchase");
}

/** The task away from a market: the next purchase starts with a fresh read and no price paid. */
const leftTheStop = ({ paidUnitPrice: _paid, prevUnitPrice: _prev, stopReadAt: _readAt, stopReads: _reads, stopSeenAt: _seenAt, ...task }: ShipTask): ShipTask => task;

/** The live reads of a market a ship makes per stop at most (meta#607): the first, and one more, to confirm a "no" or near the reserve floor. */
export const MAX_STOP_READS = 2;
/** The age from which a price seen at a stop no longer counts for a purchase (meta#607): it is read again. */
export const MAX_STOP_PRICE_AGE_MS = 5 * 60_000;

interface Quote {
  /** The task with when the stop's market was read. */
  task: ShipTask;
  /** What a unit is judged at; null where the market shows none for the good. */
  price: number | null;
  /** Not seen on the spot in this step: worked out from the stop's earlier read and what was paid since. */
  guessed: boolean;
  volume: number | null;
  readAt?: string;
}

/**
 * The price a docked ship is about to buy at (meta#607). The first batch of a stop reads the market live, one game call,
 * counted on the task before it is sent: a failed read, a restart or a repeated tick does not buy a further one, and no
 * stop makes more than `MAX_STOP_READS`. This is the only place that reads it live. A later batch judges the stored row
 * of that read at the highest of its price, the last price paid and the last one with its rise once more: a guess, and
 * `confirm` reads live instead. A row that did not keep the stop's read (it failed, or its purchase's answer was lost)
 * is read again within the same limit, and so is one older than `MAX_STOP_PRICE_AGE_MS`. A read that fails throws:
 * nothing is bought unjudged. A price is as old as when it was seen (`stopSeenAt`: an answered read or purchase), not
 * as a read that was only counted. Null where nothing that recent is left and the stop has no read left.
 */
export async function quoteAt(ctx: TaskContext & PurchaseGuard, waypoint: string, tradeSymbol: string, confirm = false): Promise<Quote | null> {
  const { task, clients, clock } = ctx;
  const goodIn = (market: MarketData | null) => market?.tradeGoods?.find((g) => g.symbol === tradeSymbol);
  const quote = (at: ShipTask, market: MarketData | null, price: number | null, guessed = false): Quote => ({
    task: at,
    price,
    guessed,
    volume: tradeVolumeOf(market, tradeSymbol),
    ...(market?.readAt === undefined ? {} : { readAt: market.readAt }),
  });
  const live = async (): Promise<Quote> => {
    // The time before the read: the row it stores is not older than this.
    const at: ShipTask = { ...task, stopReadAt: clock.now(), stopReads: (task.stopReads ?? 0) + 1 };
    await ctx.noteStopRead?.(at);
    const fresh = await clients.getFreshMarket(waypoint);
    const price = goodIn(fresh)?.purchasePrice ?? null;
    if (price === null) return quote(at, fresh, null);
    // Kept at once: the purchase this price is for may fail, and its task is not saved then.
    const seen: ShipTask = { ...at, stopSeenAt: at.stopReadAt };
    await ctx.noteStopRead?.(seen);
    return quote(seen, fresh, price);
  };

  const reads = task.stopReads ?? 0;
  const mayRead = reads < MAX_STOP_READS;
  if (reads === 0 || (confirm && mayRead)) return live();
  const stored = await clients.getStoredMarket(waypoint);
  const unknown = () => new UpstreamCallError(`the market at ${waypoint} could not be read at this stop`, "unavailable");
  // No answer from the store says nothing about the market: wait for it.
  if (stored === null) throw unknown();
  const paid = task.paidUnitPrice ?? 0;
  const readAt = task.stopReadAt;
  const storedAt = Date.parse(stored.readAt ?? "");
  const old = (at: number) => !(clock.now().getTime() - at <= MAX_STOP_PRICE_AGE_MS);
  // A row older than the read did not keep it (the read failed, its purchase's answer was lost, or market-service's
  // clock is behind): read again. With no read left, only what was paid at this stop can still stand in for it, and
  // only while a price was seen here recently.
  if (readAt == null || !(storedAt >= readAt.getTime()) || old(storedAt)) {
    if (mayRead) return live();
    if (readAt == null || old(task.stopSeenAt?.getTime() ?? NaN)) return null;
    if (paid === 0) throw unknown();
  }
  const good = goodIn(stored);
  // With nothing bought since the stop's own read, its row is what was seen, not a guess.
  if (good === undefined) return quote(task, stored, null, paid > 0);
  const rise = paid - (task.prevUnitPrice ?? paid);
  return quote(task, stored, Math.max(good.purchasePrice, paid, paid + rise), paid > 0);
}

/** What a purchase at `market` is judged on (`resultAt`), for this ship as it stands. */
export async function judgingAt(ctx: ContractContext & PurchaseGuard): Promise<Judging> {
  const { task, ship, clients, contract } = ctx;
  const system = ship.nav.systemSymbol;
  const waypoints = await clients.getSystemWaypoints(system);
  // Only the fuel depends on these rows: unread, the trip is judged without their refuel stops.
  const rows = await storedRefuelPoints(clients, system, waypoints, (err) => logFailure("contract_purchase_error", err));
  return {
    contract: {
      totalPayment: contract.totalPayment,
      goodsSpent: contract.goodsSpent ?? 0,
      onFulfilled: contract.onFulfilled,
      tradeSymbol: contract.tradeSymbol,
      destinationWaypoint: contract.destinationWaypoint,
      owed: contract.unitsRequired - task.unitsDelivered,
      deadline: "",
    },
    ship,
    routeWaypoints: toRouteWaypoints(waypoints, rows.refuelPoints, rows.unread),
    fuelCreditsPerUnitDistance: (await ctx.fuelPrice?.()) ?? 0,
  };
}

function judged(judging: Judging, market: string, price: number) {
  const at = resultAt(judging, market, price);
  if (at === null) throw new Error(`cannot judge a purchase: ${market} or ${judging.contract.destinationWaypoint} is not a known waypoint`);
  return at;
}

/**
 * The figures of the rest once `spent` more is paid at `market`, judged at `price` (meta#607). `bought` units are not
 * in the ship's snapshot yet. Undefined where the rest is not what counts (`isHalfBought`).
 */
export function restAfter(
  ctx: ContractContext,
  judging: Judging,
  market: string,
  price: number,
  spent: number,
  bought = 0
): RestFigures | undefined {
  const { ship, contract } = ctx;
  const good = contract.tradeSymbol;
  const held = heldUnits(ctx, good);
  const inventory = [...ship.cargo.inventory.filter((i) => i.symbol !== good), { symbol: good, units: held + bought }];
  const after = {
    ...judging,
    contract: { ...judging.contract, goodsSpent: judging.contract.goodsSpent + spent },
    ship: { ...ship, cargo: { ...ship.cargo, units: ship.cargo.units + bought, inventory } },
  };
  if (!isHalfBought(after.contract)) return undefined;
  const at = judged(after, market, price);
  return restFigures(at, at.unitsLeft, after.fuelCreditsPerUnitDistance);
}

/** agent-service's stored copy of the task's contract (no game call); undefined where it says nothing. */
async function storedContract({ clients, contract }: ContractContext): Promise<Contract | undefined> {
  try {
    return (await clients.getContracts()).find((c) => c.id === contract.contractId);
  } catch {
    return undefined;
  }
}

const deadlinePassed = ({ task, contract }: ContractContext): TickResult => ({
  task,
  event: "contract_deadline_passed",
  detail: { shipSymbol: task.shipSymbol, contractId: contract.contractId },
  giveBack: true,
  expired: true,
});

async function pastDeadline(ctx: ContractContext): Promise<TickResult | null> {
  const game = await storedContract(ctx);
  return game !== undefined && goneContract(game, ctx.clock.now()) === "dead" ? deadlinePassed(ctx) : null;
}

export async function buyOwed(ctx: ContractContext & PurchaseGuard): Promise<Outcome> {
  const { task, ship, clients, contract } = ctx;
  if (ctx.alreadySent === true) return afterUnknownPurchase(ctx);
  const { tradeSymbol } = contract;
  // Only the contract's own good counts toward what's owed; unrelated cargo
  // merely takes up room in the hold.
  const held = heldUnits(ctx, tradeSymbol);
  const owed = contract.unitsRequired - task.unitsDelivered - held;
  // Other goods fill the hold and nothing of the contract's is aboard to deliver: going on would skip both forever
  // (meta#452). Sell them first.
  if (owed > 0 && !canWork(ctx) && !noOtherGoods(ctx)) {
    return stay({
      task: { ...withPhase(task, "CONTRACT_TRAVEL_TO_SELL"), marketWaypoint: null },
      event: "contract_hold_full",
      detail: { shipSymbol: task.shipSymbol, contractId: contract.contractId },
    });
  }
  const docking = await dockIfNeeded(ctx, "contract");
  if (docking !== null) return stay(docking);
  const units = Math.min(owed, ship.cargo.capacity - ship.cargo.units);
  // Only a purchase has to be made at the market; with nothing to buy the step moves on from anywhere (meta#457).
  if (units > 0) {
    const elsewhere = await backToTravel(ctx, contract.procurementMarket, "CONTRACT_TRAVEL_TO_MARKET", "contract");
    if (elsewhere !== null) return stay({ ...elsewhere, task: leftTheStop(elsewhere.task) });
  }
  // Top up before the delivery leg, where the procurement market sells FUEL (meta#394).
  const refuel = await refuelIfNeeded(ctx, "contract", { waypoint: contract.destinationWaypoint, exit: "preferred" });
  if (refuel === "waiting") return null;
  if (refuel !== null) {
    // Waiting for fuel does not hold a contract past its deadline.
    const late = refuel.event === REFUEL_WAITING ? await pastDeadline(ctx) : null;
    return stay(late ?? refuel);
  }

  if (units <= 0) {
    return done({
      task: { ...leftTheStop(task), tradeSymbol },
      event: "contract_purchase_skipped",
      detail: { shipSymbol: task.shipSymbol, reason: owed <= 0 ? "cargo already holds what's owed" : "cargo full" },
    });
  }
  // Buy only what this ship can fly to the delivery point in its own flight mode (meta#394), with a full tank too
  // (meta#490), or the goods are stuck aboard. A failed read throws as it is and asks again.
  let delivery: number;
  try {
    ({ distance: delivery } = await plannedTrip(ctx, [contract.destinationWaypoint]));
  } catch (err) {
    if (!(err instanceof NoRouteError)) throw err;
    const detail = { shipSymbol: task.shipSymbol, contractId: contract.contractId, destination: contract.destinationWaypoint };
    // Goods already aboard are neither added to nor given up: the contract stays, and the delivery leg is flown as far
    // as the game allows it (the operator can change the flight mode or take the ship).
    if (heldUnits(ctx, tradeSymbol) > 0) {
      return done({
        task: { ...leftTheStop(task), tradeSymbol },
        event: "contract_purchase_skipped",
        detail: { ...detail, reason: "delivery out of range; keeping the goods aboard" },
      });
    }
    return stay({ task, event: "delivery_out_of_range", detail, giveBack: true });
  }
  // The operator may have settled the contract by hand while the ship travelled (meta#353): one read of the stored
  // copy (no game call) before the only call that spends credits. An unreadable copy or a contract missing from it
  // says nothing, so the ship buys as before; only the read is guarded, so a bug in the rule stays loud.
  const game = await storedContract(ctx);
  const handWork = game === undefined ? null : decideHandWork(task, contract, game);
  if (handWork !== null) {
    return stay({ task, event: "contract_hand_work", detail: { shipSymbol: task.shipSymbol, contractId: contract.contractId, kind: handWork.kind }, handWork });
  }
  // Past its deadline nothing can be delivered any more, so nothing is bought for it (meta#452).
  if (game !== undefined && goneContract(game, ctx.clock.now()) === "dead") return stay(deadlinePassed(ctx));
  // Nor where the contract cannot be delivered in time, flown in the ship's own mode (meta#545): every load still owed,
  // this one and there and back for each further one, for a part of a contract pays nothing. An engine whose speed the
  // stored ship does not say cannot be judged, and only the deadline itself counts.
  const speed = ship.engine?.speed;
  if (game !== undefined && speed !== undefined && speed > 0) {
    const arrival = new Date(
      ctx.clock.now().getTime() +
        deliverySeconds(ship.nav.flightMode, delivery, speed, tripsFor(contract.unitsRequired - task.unitsDelivered, contractHold(ship.cargo, tradeSymbol))) * 1000
    );
    if (arrival.getTime() >= Date.parse(game.terms.deadline)) {
      return stay({
        task,
        event: "contract_deadline_unreachable",
        detail: { shipSymbol: task.shipSymbol, contractId: contract.contractId, arrival: arrival.toISOString(), deadline: game.terms.deadline },
        giveBack: true,
        expired: true,
      });
    }
  }
  // Never at a loss (meta#607): judged on the price on the spot, before the first batch and between batches.
  const waypoint = requireTarget(contract.procurementMarket, "procurementMarket");
  // A lost answer left the price unknown and the stop has no read left: what is aboard is delivered first.
  if (held > 0 && task.stopReadAt == null && (task.stopReads ?? 0) >= MAX_STOP_READS) {
    return goOnWithWhatIsAboard({ ...ctx, task: leftTheStop(task) }, "price unknown");
  }
  const first = await quoteAt(ctx, waypoint, tradeSymbol);
  // No read left and nothing recent: what is aboard is delivered, and with nothing aboard the stop waits for a row.
  if (first === null) {
    if (held > 0) return goOnWithWhatIsAboard({ ...ctx, task: leftTheStop(task) }, "price unknown");
    throw new UpstreamCallError(`the price at ${waypoint} is too old to buy on`, "unavailable");
  }
  let quote: Quote = first;
  let judging: Judging | undefined;
  /** What finishing the contract would lose at this price, or null where it loses nothing. */
  const lossAt = async (price: number): Promise<number | null> => {
    judging ??= await judgingAt(ctx);
    const at = judged(judging, waypoint, price);
    return at.buys ? null : -at.result;
  };
  let loss = quote.price === null ? null : await lossAt(quote.price);
  // A "no" that rests on a guess is confirmed on the spot first, as far as the stop's reads allow (`quoteAt`).
  if (quote.guessed && (quote.price === null || loss !== null) && (task.stopReads ?? 0) < MAX_STOP_READS) {
    // With a read left it always answers.
    quote = (await quoteAt(ctx, waypoint, tradeSymbol, true)) ?? quote;
    loss = quote.price === null ? null : await lossAt(quote.price);
  }
  // The reserve floor (meta#638). Near it, where the money above it pays less than two batches, a batch is bought only
  // on a price read in this step: a stored one is old, whatever was paid since, and others buy there too.
  const funds =
    ctx.reserveFloor === undefined || quote.price === null || loss !== null
      ? undefined
      : { currentCredits: (await clients.getAgent()).credits - ((await ctx.openBuys?.()) ?? 0), reserveFloor: await ctx.reserveFloor() };
  const readNow = (): boolean => (quote.task.stopReads ?? 0) > (task.stopReads ?? 0);
  const breaches = (price: number, batches: number): boolean =>
    funds !== undefined && breachesReserveFloor({ ...funds, estimatedCost: batches * batchUnits(units, quote.volume) * price });
  if (quote.price !== null && !readNow() && breaches(quote.price, 2) && (task.stopReads ?? 0) < MAX_STOP_READS) {
    quote = (await quoteAt(ctx, waypoint, tradeSymbol, true)) ?? quote;
    loss = quote.price === null ? null : await lossAt(quote.price);
  }
  if (quote.price === null || loss !== null) {
    return stay({
      task: quote.task,
      event: "contract_too_dear",
      detail: { shipSymbol: task.shipSymbol, contractId: contract.contractId },
      tooDear: { market: waypoint, price: quote.price, loss, ...(quote.readAt === undefined ? {} : { readAt: quote.readAt }) },
    });
  }
  // At most the trade volume at once (meta#472); the step stays until the load is aboard. The market of the task.
  const { volume } = quote;
  const batch = batchUnits(units, volume);
  /** This trip's load takes more than one purchase. */
  const split = volume !== null && volume < Math.min(contract.unitsRequired - task.unitsDelivered, contractHold(ship.cargo, tradeSymbol));
  // The higher of the price judged at (listed, or the guess from what was paid) and the last price paid: what the floor
  // counts, and what an unclear purchase is noted at.
  const unitPrice = Math.max(quote.price, task.paidUnitPrice ?? 0);
  if (funds !== undefined) {
    if (breaches(unitPrice, 1)) {
      if (held > 0) return goOnWithWhatIsAboard({ ...ctx, task: leftTheStop(task) }, "reserve floor");
      return stay({
        task,
        event: "contract_reserve_floor",
        detail: { shipSymbol: task.shipSymbol, contractId: contract.contractId },
        giveBack: true,
        unaffordable: true,
      });
    }
    // No read left to see the price: what is aboard is delivered, else the stop waits for more money above the floor.
    if (!readNow() && breaches(unitPrice, 2)) {
      if (held > 0) return goOnWithWhatIsAboard({ ...ctx, task: leftTheStop(task) }, "price unknown");
      throw new UpstreamCallError(`the price at ${waypoint} cannot be read again this close to the reserve floor`, "unavailable");
    }
  }
  await ctx.beforePurchase?.();
  let res: Awaited<ReturnType<typeof clients.purchase>>;
  try {
    res = await clients.purchase(task.shipSymbol, tradeSymbol, batch, { price: unitPrice > 0 ? unitPrice : null, more: batch < units });
  } catch (err) {
    // Refused a second time, halfway through the load (no money left, say): deliver what is aboard.
    const refused = err instanceof UpstreamCallError && err.kind === "rejected" && task.failureCount > 0;
    if (refused && split && held > 0) return goOnWithWhatIsAboard({ ...ctx, task: leftTheStop(task) }, "purchase refused");
    throw err;
  }
  const { totalPrice } = res.data.transaction;
  const more = batch < units;
  const bought: ShipTask = { ...quote.task, stopSeenAt: ctx.clock.now(), tradeSymbol, prevUnitPrice: task.paidUnitPrice ?? null, paidUnitPrice: totalPrice / batch };
  const rest = judging === undefined ? undefined : restAfter(ctx, judging, waypoint, quote.price, totalPrice, batch);
  const result: TickResult = {
    task: more ? bought : leftTheStop(bought),
    ...(rest === undefined ? {} : { rest }),
    event: "contract_purchase",
    detail: { shipSymbol: task.shipSymbol, tradeSymbol, units: batch, totalPrice },
    spent: totalPrice,
    ...(more ? { moreToBuy: true } : {}),
  };
  return more ? stay(result) : done(result);
}

export async function deliver(ctx: ContractContext): Promise<Outcome> {
  const { task, clients, contract } = ctx;
  const docking = await dockIfNeeded(ctx, "contract");
  if (docking !== null) return stay(docking);

  const { contractId, tradeSymbol, unitsRequired } = contract;
  const units = Math.min(heldUnits(ctx, tradeSymbol), unitsRequired - task.unitsDelivered);
  if (units <= 0) {
    // Cargo hold has none of the contract good (sold off-target, or a
    // different good was extracted) — dispatching deliver with 0 units would
    // either error or no-op forever. Send the ship back to buy the right good
    // instead of burning failure budget on a call that can never progress.
    // Not finished: the step goes back to the market leg by itself, whatever is still owed.
    return stay({
      // Nothing aboard (a lost answer or sold by hand): the next load is a new trip (meta#476).
      task: { ...withPhase(task, "CONTRACT_TRAVEL_TO_MARKET"), cycleId: null, cycleBeganAt: null },
      event: "contract_deliver_skipped",
      detail: { shipSymbol: task.shipSymbol, contractId, tradeSymbol, reason: "cargo hold has none of the contract good" },
    });
  }
  const elsewhere = await backToTravel(ctx, contract.destinationWaypoint, "CONTRACT_TRAVEL_TO_DESTINATION", "contract");
  if (elsewhere !== null) return stay(elsewhere);
  await clients.deliverContract(contractId, task.shipSymbol, tradeSymbol, units);

  const unitsDelivered = task.unitsDelivered + units;
  const last = allDelivered(unitsDelivered, contract);
  return done({
    // A trip ends with its delivery; the last one goes on to the fulfil (meta#476).
    task: { ...task, unitsDelivered, cycleId: last ? task.cycleId : null, cycleBeganAt: last ? task.cycleBeganAt : null },
    event: "contract_deliver",
    detail: { shipSymbol: task.shipSymbol, contractId, tradeSymbol, units, unitsDelivered, unitsRequired },
    // Every trip, the last one too: the fulfil cannot tell who delivered (meta#492).
    finished: true,
  });
}

export async function fulfil(ctx: ContractContext): Promise<Outcome> {
  const { task, clients, contract } = ctx;
  // The response carries the settled contract, so the balance is recorded from
  // what the game actually paid rather than from the evaluation's estimate.
  // `payment` is the key the earnings checks read
  // (see fleetEvents.ts) — without it a contract-running fleet reads as having
  // earned nothing at all.
  // Widened to what may really be missing: an empty response body parses to `undefined` (see `callJson`).
  const settled = (await clients.fulfillContract(contract.contractId)) as
    | { contract?: { terms?: { payment?: { onFulfilled?: number } } } }
    | undefined;
  // The routine ends here, and the idle task it leaves hands the ship back to the planner on its very next tick.
  // Uncounted: a fulfil is never a finished cycle (meta#492), each delivery was.
  return {
    finished: true,
    uncounted: true,
    result: {
      task,
      event: "contract_fulfilled",
      detail: {
        shipSymbol: task.shipSymbol,
        contractId: contract.contractId,
        payment: settled?.contract?.terms?.payment?.onFulfilled ?? 0,
      },
    },
  };
}
