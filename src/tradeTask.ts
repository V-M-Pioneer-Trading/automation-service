/**
 * @file A trading trip (meta#483): buy one good at one market of a system, sell it at another. Nothing starts one yet.
 * The steps are `tradeRoutine`, the words are in `tradeActions.ts`. A purchase and a sale go through the trade note and
 * gate of meta#606 like any other.
 */

import { loadRoutine } from "./routine";
import type { ShipTask, TradeTrip } from "./shipTaskRepo";
import { idleTask } from "./shipTaskRepo";
import { TRADE_BUYING, type TradeNote } from "./tradeNote";
import { tradeRoutine } from "./tradeRoutine";

/** Loaded once, at import: a bad routine refuses startup. */
export const advanceTradeTask = loadRoutine("trade", tradeRoutine);

export type TradeOrder = Pick<TradeTrip, "budget" | "share" | "maxPriceAgeMs"> & {
  minMarginPercent: number;
  good: string;
  buyWaypoint: string;
  sellWaypoint: string;
};

/** The opening task of one trip. The buying market is the task's target, as every kind names it (`isIdle`). */
export const startTradeTask = (task: ShipTask, { good, buyWaypoint, sellWaypoint, ...limits }: TradeOrder): ShipTask => ({
  ...idleTask(task),
  taskKind: "trade",
  phase: "TRADE_TRAVEL_TO_BUY",
  tradeSymbol: good,
  marketWaypoint: buyWaypoint,
  destinationWaypoint: sellWaypoint,
  asteroidWaypoint: buyWaypoint,
  trade: { ...limits, spent: 0, unitsBought: 0, rerouted: false, estimated: false },
});

/** Goods bought and on the way to be sold. While it still buys, the scheduler sends a failing task on to the sale. */
export const tradeCargoAtStake = (task: ShipTask): boolean => !TRADE_BUYING.includes(task.phase);

/**
 * What a settled purchase or sale whose answer was lost adds to the trip, at the note's price. Nothing for another kind.
 * The revenue of a sale is booked as every sale's is.
 */
export function bookUnclearTrade(task: ShipTask, note: TradeNote, units: number): Pick<ShipTask, "trade"> | Record<string, never> {
  const { trade } = task;
  if (trade == null || note.price === null) return {};
  if (note.action !== "buy") return { trade: { ...trade, estimated: true } };
  return {
    trade: {
      ...trade,
      spent: trade.spent + units * note.price,
      unitsBought: trade.unitsBought + units,
      ...(units > 0 ? { buyBatches: (trade.buyBatches ?? Math.min(trade.unitsBought, 1)) + 1 } : {}),
      ...(units > 0 && trade.unitsBought === 0 ? { firstBuyPrice: note.price } : {}),
      estimated: true,
    },
  };
}
