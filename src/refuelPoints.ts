/**
 * Where a ship can refuel (meta#394): a waypoint whose market sells FUEL, and nothing else does it. A marketplace
 * trait or a fuel station's type is not evidence.
 */

import { UpstreamCallError, type GameReads, type MarketData, type WaypointSummary } from "./gameClients";

export const isMarketplace = (w: WaypointSummary): boolean => w.traits.some((t) => t.symbol === "MARKETPLACE");

/** `exchange` and `exports` are listed without a ship at the market. `imports` means the market buys FUEL, not sells it. */
export const sellsFuel = (market: MarketData | null): boolean =>
  [...(market?.exchange ?? []), ...(market?.exports ?? [])].some((good) => good.symbol === "FUEL");

/** The stored row, or null where there is none or it cannot be read. */
async function storedMarket(clients: GameReads, waypointSymbol: string): Promise<MarketData | null> {
  try {
    return (await clients.getStoredMarket(waypointSymbol)) ?? null;
  } catch (err) {
    if (err instanceof UpstreamCallError) return null;
    throw err;
  }
}

/** What the stored row says, for a decision that must not fail on it: no row or an unreadable one is a no. */
export const storedSellsFuel = async (clients: GameReads, waypointSymbol: string): Promise<boolean> =>
  sellsFuel(await storedMarket(clients, waypointSymbol));

/**
 * The refuel points among a system's waypoints: one stored read for the system (meta#480), no game call. `rows` holds
 * what was read, `unread` the marketplaces with no row, all of them when the read failed (meta#456). `onUnread` hears of
 * that failure, for a caller that must not take it as "no FUEL" when it ends in no route.
 */
export async function storedRefuelPoints(
  clients: GameReads,
  systemSymbol: string,
  waypoints: WaypointSummary[],
  onUnread?: (err: UpstreamCallError) => void
): Promise<{ refuelPoints: Set<string>; unread: Set<string>; rows: Map<string, MarketData> }> {
  const marketplaces = waypoints.filter(isMarketplace).map((w) => w.symbol);
  let stored: MarketData[] = [];
  if (marketplaces.length > 0) {
    try {
      stored = await clients.getStoredMarkets(systemSymbol);
    } catch (err) {
      if (!(err instanceof UpstreamCallError)) throw err;
      onUnread?.(err);
    }
  }
  const bySymbol = new Map(stored.map((market) => [market.symbol, market]));
  const rows = marketplaces.map((symbol) => bySymbol.get(symbol) ?? null);
  return {
    refuelPoints: new Set(marketplaces.filter((_, i) => sellsFuel(rows[i]))),
    unread: new Set(marketplaces.filter((_, i) => rows[i] === null)),
    rows: new Map(marketplaces.flatMap((symbol, i) => {
      const row = rows[i];
      return row === null ? [] : [[symbol, row] as const];
    })),
  };
}
