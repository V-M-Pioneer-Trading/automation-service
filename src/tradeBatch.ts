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

/** The purchases that bring `units` in loads of at most `hold`. */
export function purchasesNeeded(units: number, hold: number, volume: number): number {
  const load = hold > 0 ? Math.min(hold, units) : units;
  if (load <= 0) return 0;
  const full = Math.floor(units / load);
  return full * Math.ceil(load / volume) + Math.ceil((units - full * load) / volume);
}
