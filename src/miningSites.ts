/**
 * Which waypoints can be mined, and how far the ore then has to go (meta#532). Read from the waypoints and the stored
 * market rows alone: no game call.
 */

import type { MarketData, WaypointSummary } from "./gameClients";
import { lookup } from "./lookup";
import { isMarketplace } from "./refuelPoints";

/** `ASTEROID_BASE` is a station, not a place to extract at. */
const MINEABLE_TYPES: ReadonlySet<string> = new Set(["ASTEROID", "ENGINEERED_ASTEROID", "ASTEROID_FIELD"]);

/** What a deposit trait yields that a market can buy, from the trait descriptions. */
const DEPOSIT_GOODS: Record<string, string[]> = {
  COMMON_METAL_DEPOSITS: ["IRON_ORE", "COPPER_ORE", "ALUMINUM_ORE"],
  MINERAL_DEPOSITS: ["SILICON_CRYSTALS", "QUARTZ_SAND"],
  PRECIOUS_METAL_DEPOSITS: ["GOLD_ORE", "SILVER_ORE", "PLATINUM_ORE"],
  RARE_METAL_DEPOSITS: ["URANITE_ORE", "MERITIUM_ORE"],
};

/**
 * The way from an asteroid to its nearest buyer in a straight line; `no-buyer` when every market's row was read and
 * none lists its ores; `unknown` when that cannot be said (no deposit trait, or a row unread and no buyer among the rest).
 */
export type SellLeg = number | "no-buyer" | "unknown";

/** Does the row list `good`, as something it buys, sells or exchanges? Listed without a ship there. */
export const listsGood = (market: MarketData, good: string): boolean =>
  [...(market.imports ?? []), ...(market.exports ?? []), ...(market.exchange ?? [])].some((g) => g.symbol === good);

export function miningSites(
  waypoints: WaypointSummary[],
  rows: ReadonlyMap<string, MarketData>,
  unread: ReadonlySet<string>
): Map<string, SellLeg> {
  const markets = waypoints.filter(isMarketplace);
  const sellLeg = (asteroid: WaypointSummary): SellLeg => {
    const goods = asteroid.traits.flatMap((t) => lookup(DEPOSIT_GOODS, t.symbol) ?? []);
    if (goods.length === 0) return "unknown";
    const buyers = markets.filter((m) => {
      const row = rows.get(m.symbol);
      return row !== undefined && goods.some((good) => listsGood(row, good));
    });
    if (buyers.length > 0) return Math.min(...buyers.map((m) => Math.round(Math.hypot(m.x - asteroid.x, m.y - asteroid.y))));
    return unread.size > 0 ? "unknown" : "no-buyer";
  };
  return new Map(waypoints.filter((w) => MINEABLE_TYPES.has(w.type)).map((w) => [w.symbol, sellLeg(w)]));
}
