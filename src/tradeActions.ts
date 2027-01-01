/**
 * @file The words of the trading routine (meta#483). A trip never buys at a loss by what it knows: each batch is judged
 * on the price on the spot (`quoteAt`, meta#607) against the selling market's stored price, which is asked again before
 * every batch.
 */

import { leftTheStop, MAX_STOP_READS, quoteAt } from "./contractActions";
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
  NoRouteError,
  plannedTrip,
  readMarketHere,
  refuelIfNeeded,
  requireTarget,
  tripOf,
  tripOutOf,
  withPhase,
} from "./taskFsm";
import { batchUnits, tradeVolumeOf } from "./tradeBatch";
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

/** The selling market's stored price, no older than the trip allows (0 game calls), or why there is none. */
async function sellingPrice({ task, clients, clock }: Ctx): Promise<number | string> {
  const row = await clients.getStoredMarket(sellMarketOf(task));
  const good = row?.tradeGoods?.find((g) => g.symbol === goodOf(task));
  if (good === undefined) return "the selling market does not buy the good";
  const age = clock.now().getTime() - Date.parse(row?.readAt ?? "");
  return age <= tripIn(task).maxPriceAgeMs ? good.sellPrice : "the selling price is too old";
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
  const refuel = await refuelIfNeeded(ctx, "trade");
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
  const fuel = trip.unitsBought === 0 ? distance * fuelPrice : 0;
  const judge = (price: number | null, volume: number | null): { units: number; batch: number } | string => {
    if (price === null) return "the buying market shows no price";
    // Trading buys nothing where no trade volume is known.
    if (volume === null) return "the buying market shows no trade volume";
    const units = Math.min(room, Math.max(0, Math.floor(allowed / price)));
    const batch = batchUnits(units, volume);
    if (batch < 1) return "not enough credits";
    const gain = batch * (selling - price) - fuel;
    return gain > 0 && gain >= trip.minProfit ? { units, batch } : "the next batch does not gain enough";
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
    trade: { ...trip, spent: trip.spent + totalPrice, unitsBought: trip.unitsBought + batch },
  };
  const result: TickResult = {
    task: more ? bought : leftTheStop(bought),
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
  // An outage is not "no better market".
  if (unread.length > 0) throw unread[0];
  const map = toRouteWaypoints(waypoints, refuelPoints, unreadRows);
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
    const candidate = { waypoint: w.symbol, value: units * price - flight.distance * fuelPrice, priced: price > 0 };
    if (best === null || (candidate.priced === best.priced ? candidate.value > best.value : candidate.priced)) best = candidate;
  }
  return best;
}

const rerouteTo = (task: ShipTask, waypoint: string): TickResult => ({
  task: { ...withPhase(task, "TRADE_TRAVEL_TO_SELL"), destinationWaypoint: waypoint, trade: { ...tripIn(task), rerouted: true } },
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
        ? { also: { event: "trade_loss", detail: { ...ends, amount: Math.ceil(loss), units: trip.unitsBought, estimated: trip.estimated } } }
        : {}),
    },
  };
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
  const refuel = await refuelIfNeeded(ctx, "trade");
  if (refuel !== null) return stay(refuel);

  const stalled = (): Outcome =>
    stay({
      task,
      event: "trade_no_market_found",
      detail: { shipSymbol: task.shipSymbol, market: waypoint, tradeSymbol: good },
      stalled: true,
    });
  const market = await readMarketHere(ctx, waypoint);
  if (!hasPrices(market)) return stalled();
  const observations = { marketsRefreshed: [waypoint] };
  const sold = market.tradeGoods?.find((g) => g.symbol === good);
  const fuelPrice = (await ctx.fuelPrice?.()) ?? 0;
  if (sold === undefined) {
    const other = await bestBuyer(ctx, held, fuelPrice);
    return other === null ? stalled() : stay({ ...rerouteTo(task, other.waypoint), observations });
  }

  let trip = tripIn(task);
  // Below what was paid: one look for a market that brings more, then sell here whatever the price.
  if (!trip.rerouted && trip.unitsBought > 0 && sold.sellPrice < trip.spent / trip.unitsBought) {
    const other = await bestBuyer(ctx, held, fuelPrice, trip.maxPriceAgeMs);
    if (other !== null && other.value > held * sold.sellPrice) return stay({ ...rerouteTo(task, other.waypoint), observations });
    trip = { ...trip, rerouted: true };
  }
  const units = batchUnits(held, tradeVolumeOf(market, good));
  const res = await clients.sell(task.shipSymbol, good, units, { price: sold.sellPrice, more: false });
  const { totalPrice } = res.data.transaction;
  return stay({
    task: { ...task, trade: trip, cycleRevenue: task.cycleRevenue + totalPrice },
    event: "trade_sell",
    detail: { shipSymbol: task.shipSymbol, tradeSymbol: good, waypoint, units, totalPrice },
    observations,
  });
}
