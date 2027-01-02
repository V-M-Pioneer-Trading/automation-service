/**
 * @file The one place that splits a trade (meta#472): no purchase and no sale is larger than the market's trade volume
 * for the good, "the maximum number of units that can be purchased or sold at this market in a single trade". One batch
 * per tick; the step stays until the rest is traded. Where no volume is known the whole amount is sent, as before.
 */

import type { MarketData } from "./gameClients";

/** The market's trade volume for `good`, or null when it shows none. */
export function tradeVolumeOf(market: MarketData | null, good: string): number | null {
  const volume = market?.tradeGoods?.find((g) => g.symbol === good)?.tradeVolume;
  return typeof volume === "number" && Number.isInteger(volume) && volume > 0 ? volume : null;
}

/** The units of the next trade. */
export const batchUnits = (units: number, volume: number | null): number => (volume === null ? units : Math.min(units, volume));

/**
 * The share by which one purchase of this trip raised the buying price, from the first purchase's price to the one asked
 * now over the `batches` bought between them. A price that did not rise is 0.
 */
export const risePerBatch = (price: number, firstPrice: number, batches: number): number =>
  batches > 0 && price > firstPrice ? (price / firstPrice) ** (1 / batches) - 1 : 0;

/**
 * What `units` of a trip are expected to bring at `price`, sold after the `before` units it holds already, in sales of
 * `volume` (meta#483). **An assumption, not a measurement**: each sale lowers the selling price by `rise`, the share one
 * of our own purchases raised the buying price (`risePerBatch`), compounded over the sales before it. No rise is no
 * fall, and with no volume known everything goes in one sale.
 */
export function expectedRevenue(units: number, before: number, volume: number | null, price: number, rise: number): number {
  if (volume === null || rise <= 0) return units * price;
  const left = Math.max(0, 1 - rise);
  let revenue = 0;
  for (let at = before; at < before + units; ) {
    const sale = Math.floor(at / volume);
    const sold = Math.min(before + units, (sale + 1) * volume) - at;
    revenue += sold * price * left ** sale;
    at += sold;
  }
  return revenue;
}

/** Does a batch of `cost` that gains `gain` clear the margin? It must gain something also at a margin of 0. */
export const clearsMargin = (gain: number, cost: number, marginPercent: number): boolean => gain > 0 && gain * 100 >= cost * marginPercent;

/** The purchases that bring `units` in loads of at most `hold`. */
export function purchasesNeeded(units: number, hold: number, volume: number): number {
  const load = hold > 0 ? Math.min(hold, units) : units;
  if (load <= 0) return 0;
  const full = Math.floor(units / load);
  return full * Math.ceil(load / volume) + Math.ceil((units - full * load) / volume);
}
