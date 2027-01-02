/**
 * @file The words of the trading routine (meta#483). A trip never buys at a loss by what it knows: each batch is judged
 * on the price on the spot (`quoteAt`, meta#607) against the selling market's stored price, which is asked again before
 * every batch.
 */

import { leftTheStop, MAX_STOP_PRICE_AGE_MS, MAX_STOP_READS, quoteAt } from "./contractActions";
import { fuelBurnt } from "./contractFigures";
import { UpstreamCallError, type MarketData } from "./gameClients";
import { listsGood } from "./miningSites";
import { isMarketplace, storedRefuelPoints } from "./refuelPoints";
import type { Outcome, Place, RoutineContext } from "./routine";
import { toRouteWaypoints } from "./routeCost";
import type { ShipTask, TradeTrip } from "./shipTaskRepo";
import type { TickResult } from "./taskFsm";
import {
  backToTravel,
  dockIfNeeded,
  hasPrices,
  isFresh,
  NoRouteError,
  plannedTrip,
  refuelIfNeeded,
  requireTarget,
  tankIsFull,
  tripOf,
  tripOutOf,
  withPhase,
} from "./taskFsm";
import { KNOB_DEFINITIONS_BY_NAME } from "./knobs";
import { batchUnits, clearsMargin, expectedRevenue, risePerBatch, tradeVolumeOf } from "./tradeBatch";
import { heldOf } from "./tradeNote";

type Ctx = RoutineContext<"trade">;

const stay = (result: TickResult): Outcome => ({ result, finished: false });
const done = (result: TickResult): Outcome => ({ result, finished: true });

const tripIn = (task: ShipTask): TradeTrip => requireTarget(task.trade ?? null, "trade");
const goodOf = (task: ShipTask): string => requireTarget(task.tradeSymbol, "tradeSymbol");
const buyMarketOf = (task: ShipTask): string => requireTarget(task.marketWaypoint, "marketWaypoint");
const sellMarketOf = (task: ShipTask): string => requireTarget(task.destinationWaypoint, "destinationWaypoint");

export const tradeBuyMarket = ({ task }: Ctx): Place => ({ waypoint: buyMarketOf(task), onward: [sellMarketOf(task)] });
export const tradeSellMarket = ({ task }: Ctx): Place => ({ waypoint: sellMarketOf(task) });

/** The buy step ended with nothing bought: the trip ends there. */
export const nothingBought = ({ task }: Ctx): boolean => tripIn(task).unitsBought === 0;

/**
 * No further purchase. With goods bought the ship goes to sell them; with none the task ends, uncounted and with nothing
 * spent on goods.
 */
function stopBuying(ctx: Ctx, reason: string, task: ShipTask = ctx.task): Outcome {
  const result: TickResult = {
    task: leftTheStop(task),
    event: "trade_buy_stopped",
    detail: { shipSymbol: task.shipSymbol, tradeSymbol: task.tradeSymbol, waypoint: task.marketWaypoint, reason },
  };
  return tripIn(task).unitsBought === 0 ? { result, finished: true, uncounted: true } : done(result);
}

/**
 * The selling market's stored price and trade volume, the price no older than the trip allows (0 game calls), or why
 * there is none.
 */
async function sellingPrice({ task, clients, clock }: Ctx): Promise<{ price: number; volume: number | null } | string> {
  const row = await clients.getStoredMarket(sellMarketOf(task));
  const good = row?.tradeGoods?.find((g) => g.symbol === goodOf(task));
  if (good === undefined) return "the selling market does not buy the good";
  const age = clock.now().getTime() - Date.parse(row?.readAt ?? "");
  return age <= tripIn(task).maxPriceAgeMs ? { price: good.sellPrice, volume: tradeVolumeOf(row, goodOf(task)) } : "the selling price is too old";
}

export async function buyTradeBatch(ctx: Ctx): Promise<Outcome> {
  const { task, ship, clients } = ctx;
  const trip = tripIn(task);
  const good = goodOf(task);
  const waypoint = buyMarketOf(task);
  const held = heldOf(ship, good);
  // A confirmed cycle buys once (meta#484): an unknown outcome with nothing aboard is not sent again.
  if (ctx.alreadySent === true) {
    if (held === 0) throw new UpstreamCallError("the outcome of this cycle's purchase is unknown; it is not sent again", "unavailable");
    return stopBuying(ctx, "this cycle already sent its purchase");
  }
  // Goods of the same good that the trip did not buy would be sold as its own.
  if (trip.unitsBought === 0 && held > 0) return stopBuying(ctx, "the good is already aboard");
  const docking = await dockIfNeeded(ctx, "trade");
  if (docking !== null) return stay(docking);
  const elsewhere = await backToTravel(ctx, waypoint, "TRADE_TRAVEL_TO_BUY", "trade");
  if (elsewhere !== null) return stay({ ...elsewhere, task: leftTheStop(elsewhere.task) });
  // Refused: nothing more is bought that the fuel aboard cannot fly to the selling market (meta#634).
  const refuel = await refuelIfNeeded(ctx, "trade", { waypoint: sellMarketOf(task), exit: "preferred" });
  if (refuel === "waiting") return null;
  if (refuel !== null) return stay(refuel);

  const room = ship.cargo.capacity - ship.cargo.units;
  if (room <= 0) return stopBuying(ctx, "cargo full");
  if (trip.budget - trip.spent <= 0) return stopBuying(ctx, "budget spent");
  // Nothing is bought that cannot be flown to the selling market.
  let distance: number;
  try {
    ({ distance } = await plannedTrip(ctx, [sellMarketOf(task)]));
  } catch (err) {
    if (!(err instanceof NoRouteError)) throw err;
    return stopBuying(ctx, "the selling market is out of reach");
  }
  const selling = await sellingPrice(ctx);
  if (typeof selling === "string") return stopBuying(ctx, selling);

  const first = await quoteAt(ctx, waypoint, good);
  if (first === null) return stopBuying(ctx, "the buying price is unknown");
  let quote = first;
  const [agent, committed, floor, fuelPrice] = await Promise.all([
    clients.getAgent(),
    ctx.committedByOthers?.() ?? 0,
    ctx.reserveFloor?.() ?? 0,
    ctx.fuelPrice?.() ?? 0,
  ]);
  const above = agent.credits - committed - floor;
  // The share and the budget cover the whole trip.
  const allowed = Math.min(trip.share * (above + trip.spent), trip.budget) - trip.spent;
  // The fuel of the way to the selling market counts against the first batch.
  const fuel = trip.unitsBought === 0 ? fuelBurnt(ship, [sellMarketOf(task)], distance) * fuelPrice : 0;
  const judge = (price: number | null, volume: number | null): { units: number; batch: number } | string => {
    if (price === null) return "the buying market shows no price";
    // Trading buys nothing where no trade volume is known.
    if (volume === null) return "the buying market shows no trade volume";
    const units = Math.min(room, Math.max(0, Math.floor(allowed / price)));
    const batch = batchUnits(units, volume);
    if (batch < 1) return "not enough credits";
    // A first purchase booked from a lost answer left no price: what was paid on average stands in.
    const first = trip.firstBuyPrice ?? (trip.unitsBought > 0 ? trip.spent / trip.unitsBought : price);
    // A trip without the count is taken as one purchase, which can only overstate the rise.
    const rise = risePerBatch(price, first, trip.buyBatches ?? Math.min(trip.unitsBought, 1));
    const cost = batch * price;
    const gain = expectedRevenue(batch, trip.unitsBought, selling.volume, selling.price, rise) - fuel - cost;
    const margin = trip.minMarginPercent ?? KNOB_DEFINITIONS_BY_NAME.get("trade.minMarginPercent")?.default ?? 0;
    return clearsMargin(gain, cost, margin) ? { units, batch } : "the next batch does not gain enough";
  };
  let judged = judge(quote.price, quote.volume);
  // A "no" that rests on a guess is confirmed on the spot first, as far as the stop's reads allow (`quoteAt`).
  if (typeof judged === "string" && quote.guessed && (quote.task.stopReads ?? 0) < MAX_STOP_READS) {
    quote = (await quoteAt({ ...ctx, task: quote.task }, waypoint, good, true)) ?? quote;
    judged = judge(quote.price, quote.volume);
  }
  if (typeof judged === "string") return stopBuying(ctx, judged, quote.task);
  // `judge` answers a size only where there is a price.
  const price = quote.price ?? 0;
  const { units, batch } = judged;
  const more = batch < units;

  await ctx.beforePurchase?.();
  let res: Awaited<ReturnType<typeof clients.purchase>>;
  try {
    res = await clients.purchase(task.shipSymbol, good, batch, { price, more });
  } catch (err) {
    // A clear refusal of the game: nothing was bought and nothing more is tried.
    if (err instanceof UpstreamCallError && (err.kind === "rejected" || err.kind === "malformed")) {
      return stopBuying(ctx, "purchase refused", quote.task);
    }
    throw err;
  }
  const { totalPrice } = res.data.transaction;
  const bought: ShipTask = {
    ...quote.task,
    stopSeenAt: ctx.clock.now(),
    prevUnitPrice: task.paidUnitPrice ?? null,
    paidUnitPrice: totalPrice / batch,
    trade: {
      ...trip,
      spent: trip.spent + totalPrice,
      unitsBought: trip.unitsBought + batch,
      buyBatches: (trip.buyBatches ?? Math.min(trip.unitsBought, 1)) + 1,
      ...(trip.unitsBought === 0 ? { firstBuyPrice: totalPrice / batch } : {}),
    },
  };
  const result: TickResult = {
    task: more ? bought : leftTheStop(bought),
    paid: totalPrice,
    event: "trade_purchase",
    detail: { shipSymbol: task.shipSymbol, tradeSymbol: good, waypoint, units: batch, totalPrice },
    ...(more ? { moreToBuy: true } : {}),
  };
  return more ? stay(result) : done(result);
}

/**
 * The other market of the system where the units aboard bring the most after the fuel of the flight there, from stored
 * rows alone, or null. With `maxAgeMs` only a price that recent counts; without, a market that only lists the good is
 * better than none.
 */
async function bestBuyer(
  ctx: Ctx,
  units: number,
  fuelPrice: number,
  maxAgeMs?: number
): Promise<{ waypoint: string; value: number } | null> {
  const { task, ship, clients, clock } = ctx;
  const system = ship.nav.systemSymbol;
  const good = goodOf(task);
  const waypoints = await clients.getSystemWaypoints(system);
  const unread: UpstreamCallError[] = [];
  const { refuelPoints, rows, unread: unreadRows } = await storedRefuelPoints(clients, system, waypoints, (err) => unread.push(err));
  // The caller asked for fuel here first: a tank still short got none, so no flight may count on it.
  const fuelled = new Set(refuelPoints);
  if (!tankIsFull(ship)) fuelled.delete(ship.nav.waypointSymbol);
  // An outage is not "no better market".
  if (unread.length > 0) throw unread[0];
  const map = toRouteWaypoints(waypoints, fuelled, unreadRows);
  const priceAt = (row: MarketData): number | null => {
    const sold = row.tradeGoods?.find((g) => g.symbol === good);
    if (maxAgeMs === undefined) return sold?.sellPrice ?? (!hasPrices(row) && listsGood(row, good) ? 0 : null);
    return clock.now().getTime() - Date.parse(row.readAt ?? "") <= maxAgeMs ? (sold?.sellPrice ?? null) : null;
  };
  let best: { waypoint: string; value: number; priced: boolean } | null = null;
  for (const w of waypoints.filter(isMarketplace)) {
    const row = rows.get(w.symbol);
    const price = row === undefined || w.symbol === ship.nav.waypointSymbol ? null : priceAt(row);
    if (price === null) continue;
    const through: [string[], string] = [[w.symbol], ship.nav.waypointSymbol];
    const flight =
      tripOutOf(ship)(map, through[1], through[0], ship.fuel.current, ship.fuel.capacity) ??
      tripOf(ship)(map, through[1], through[0], ship.fuel.current, ship.fuel.capacity);
    if (flight === null) continue;
    const candidate = { waypoint: w.symbol, value: units * price - fuelBurnt(ship, [w.symbol], flight.distance) * fuelPrice, priced: price > 0 };
    if (best === null || (candidate.priced === best.priced ? candidate.value > best.value : candidate.priced)) best = candidate;
  }
  return best;
}

/** `looked` where this was the one look for a better price; finding a buyer at all does not use it up. */
const rerouteTo = (task: ShipTask, waypoint: string, looked: boolean): TickResult => ({
  task: {
    ...leftTheStop(withPhase(task, "TRADE_TRAVEL_TO_SELL")),
    destinationWaypoint: waypoint,
    trade: { ...tripIn(task), rerouted: looked || tripIn(task).rerouted },
  },
  event: "trade_rerouted",
  detail: { shipSymbol: task.shipSymbol, tradeSymbol: task.tradeSymbol, from: task.destinationWaypoint, to: waypoint },
});

/** The trip is over: what it brought against what the goods cost. */
function finishTrade(ctx: Ctx): Outcome {
  const { task } = ctx;
  const trip = tripIn(task);
  const ends = { shipSymbol: task.shipSymbol, good: task.tradeSymbol, buyWaypoint: task.marketWaypoint, sellWaypoint: task.destinationWaypoint };
  const loss = trip.spent - task.cycleRevenue;
  return {
    finished: true,
    // A hold emptied by hand is no finished cycle.
    ...(task.cycleRevenue > 0 ? {} : { uncounted: true }),
    result: {
      task,
      event: "trade_finished",
      detail: { ...ends, units: trip.unitsBought, spent: trip.spent, revenue: task.cycleRevenue, rerouted: trip.rerouted },
      ...(loss > 0
        ? { also: { event: "trade_loss", detail: { ...ends, amount: Math.ceil(loss), units: trip.unitsBought, estimated: trip.estimated }, withSave: true } }
        : {}),
    },
  };
}

/**
 * Failures of a sale whose market could not be read. The scheduler has the ship wait before it asks again, as after a
 * step that stalled (meta#393): a read is a game call.
 */
export const unreadSales = new WeakSet();

/**
 * The market the goods are about to be sold at, and the price the batch is decided on. The stored row serves where it is
 * fresh and was read after our last sale here, else the market is read live. A live read counts towards the
 * `MAX_STOP_READS` of a stop only where it brought prices no older than `MAX_STOP_PRICE_AGE_MS`. Past the limit the
 * price is worked out from what our own sales got: the last one with its fall once more. No price older than that age
 * decides a sale: the market is read again, also past the limit. Past the limit a market is read too where nothing
 * shows the good there: the goods have to go. Null where the read's answer brought no prices: nothing is sold on the old
 * row then. A read that fails throws, marked in `unreadSales`, unless a recent price stands in for it (`unread`).
 */
async function saleQuote(ctx: Ctx): Promise<{ task: ShipTask; market: MarketData; price: number | null; unread?: UpstreamCallError } | null> {
  const { task, clients, clock } = ctx;
  const good = goodOf(task);
  const waypoint = sellMarketOf(task);
  const listed = (market: MarketData) => market.tradeGoods?.find((g) => g.symbol === good)?.sellPrice ?? null;
  const recent = (at: number) => clock.now().getTime() - at <= MAX_STOP_PRICE_AGE_MS;
  let stored: MarketData | null = null;
  try {
    stored = await clients.getStoredMarket(waypoint);
  } catch (err) {
    if (!(err instanceof UpstreamCallError)) throw err;
  }
  const last = task.paidUnitPrice ?? null;
  const readAt = Date.parse(stored?.readAt ?? "");
  const sinceOurSale = stored !== null && (last === null || readAt > (task.stopSeenAt?.getTime() ?? NaN));
  if (stored !== null && sinceOurSale && hasPrices(stored) && isFresh(stored, clock.now())) {
    return { task, market: stored, price: listed(stored) };
  }
  // When what the stored row or our own sales say of the price was seen.
  const usable = stored !== null && listed(stored) !== null && recent(sinceOurSale ? readAt : (task.stopSeenAt?.getTime() ?? NaN));
  const reads = task.stopReads ?? 0;
  let failed: UpstreamCallError | undefined;
  if (reads < MAX_STOP_READS || !usable) {
    try {
      const market = await clients.getFreshMarket(waypoint);
      // An answer without prices leaves the old ones and their `readAt` (meta#480): it brought none.
      if (!hasPrices(market) || !recent(Date.parse(market.readAt ?? ""))) return null;
      const at: ShipTask = { ...task, stopReads: reads + 1 };
      await ctx.noteStopRead?.(at);
      return { task: at, market, price: listed(market) };
    } catch (err) {
      if (!(err instanceof UpstreamCallError)) throw err;
      failed = err;
    }
  }
  if (stored === null || !usable) {
    // A price that is not usable had its read tried above, so the failure is there.
    const err = failed ?? new UpstreamCallError(`no recent price of the market at ${waypoint}`, "unavailable");
    unreadSales.add(err);
    throw err;
  }
  const row = listed(stored) ?? 0;
  const from = { task, market: stored, unread: failed };
  if (last === null || sinceOurSale) return { ...from, price: row };
  const fall = last - (task.prevUnitPrice ?? last);
  return { ...from, price: Math.max(1, Math.min(row, last, last + fall)) };
}

/** One sale a tick. It never waits for a better price: only for a market that shows one, or that buys the good. */
export async function sellTradeBatch(ctx: Ctx): Promise<Outcome> {
  const { task, ship, clients } = ctx;
  const good = goodOf(task);
  const waypoint = sellMarketOf(task);
  const docking = await dockIfNeeded(ctx, "trade");
  if (docking !== null) return stay(docking);
  const held = heldOf(ship, good);
  if (held === 0) {
    const refuel = await refuelIfNeeded(ctx, "trade");
    return refuel === null ? finishTrade(ctx) : stay(refuel);
  }
  const elsewhere = await backToTravel(ctx, waypoint, "TRADE_TRAVEL_TO_SELL", "trade");
  if (elsewhere !== null) return stay(elsewhere);

  const stalled = (): Outcome =>
    stay({
      task,
      event: "trade_no_market_found",
      detail: { shipSymbol: task.shipSymbol, market: waypoint, tradeSymbol: good },
      stalled: true,
    });
  const quote = await saleQuote(ctx);
  if (quote === null) return stalled();
  const { market, price } = quote;
  const observations = { marketsRefreshed: [waypoint] };
  const fuelPrice = (await ctx.fuelPrice?.()) ?? 0;
  // Another market is looked for with a full tank, where FUEL is sold here.
  const refuelFirst = async (): Promise<Outcome | null> => {
    const refuel = await refuelIfNeeded({ ...ctx, task: quote.task }, "trade");
    return refuel === null ? null : stay(refuel);
  };
  if (price === null) {
    const refuel = await refuelFirst();
    if (refuel !== null) return refuel;
    const other = await bestBuyer(ctx, held, fuelPrice);
    return other === null ? stalled() : stay({ ...rerouteTo(quote.task, other.waypoint, false), observations });
  }

  let trip = tripIn(task);
  // Below what was paid: one look for a market that brings more, then sell here whatever the price.
  if (!trip.rerouted && trip.unitsBought > 0 && price < trip.spent / trip.unitsBought) {
    const refuel = await refuelFirst();
    if (refuel !== null) return refuel;
    const other = await bestBuyer(ctx, held, fuelPrice, trip.maxPriceAgeMs);
    if (other !== null && other.value > held * price) return stay({ ...rerouteTo(quote.task, other.waypoint, true), observations });
    trip = { ...trip, rerouted: true };
  }
  const units = batchUnits(held, tradeVolumeOf(market, good));
  let res: Awaited<ReturnType<typeof clients.sell>>;
  try {
    res = await clients.sell(task.shipSymbol, good, units, { price, more: false });
  } catch (err) {
    // With the market unread too, the next attempt would read it again at once.
    if (quote.unread !== undefined) unreadSales.add(err as object);
    throw err;
  }
  const { totalPrice } = res.data.transaction;
  return stay({
    task: {
      ...quote.task,
      stopSeenAt: ctx.clock.now(),
      prevUnitPrice: task.paidUnitPrice ?? null,
      paidUnitPrice: totalPrice / units,
      trade: trip,
      cycleRevenue: task.cycleRevenue + totalPrice,
    },
    event: "trade_sell",
    // The price of every sale of a trip in order (`cycle`, `unitsHeld` before it): what the assumed fall of
    // `expectedRevenue` is measured against later.
    detail: {
      shipSymbol: task.shipSymbol,
      tradeSymbol: good,
      waypoint,
      units,
      totalPrice,
      unitPrice: totalPrice / units,
      unitsHeld: held,
      tradeVolume: tradeVolumeOf(market, good),
      cycle: task.cycleId,
    },
    observations,
  });
}
