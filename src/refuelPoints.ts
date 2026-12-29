/**
 * Where a ship can refuel (meta#394): a waypoint whose market sells FUEL, and nothing else does it. A marketplace
 * trait or a fuel station's type is not evidence.
 */

import { UpstreamCallError, type GameClients, type MarketData, type WaypointSummary } from "./gameClients";

export const isMarketplace = (w: WaypointSummary): boolean => w.traits.some((t) => t.symbol === "MARKETPLACE");

/** `exchange` and `exports` are listed without a ship at the market. `imports` means the market buys FUEL, not sells it. */
export const sellsFuel = (market: MarketData | null): boolean =>
  [...(market?.exchange ?? []), ...(market?.exports ?? [])].some((good) => good.symbol === "FUEL");

/** What the stored row says, for a decision that must not fail on it: no row or an unreadable one is a no. */
export async function storedSellsFuel(
  clients: GameClients,
  waypointSymbol: string,
  onUnread?: (err: UpstreamCallError) => void
): Promise<boolean> {
  try {
    return sellsFuel(await clients.getStoredMarket(waypointSymbol));
  } catch (err) {
    if (err instanceof UpstreamCallError) {
      onUnread?.(err);
      return false;
    }
    throw err;
  }
}

/**
 * The refuel points among a system's waypoints: one stored read per marketplace, no game call. `onUnread` hears of a
 * row that could not be read, for a caller that must not take that as "no FUEL" when it ends in no route.
 */
export async function storedRefuelPoints(
  clients: GameClients,
  waypoints: WaypointSummary[],
  onUnread?: (err: UpstreamCallError) => void
): Promise<Set<string>> {
  const marketplaces = waypoints.filter(isMarketplace).map((w) => w.symbol);
  const sells = await Promise.all(marketplaces.map((symbol) => storedSellsFuel(clients, symbol, onUnread)));
  return new Set(marketplaces.filter((_, i) => sells[i]));
}
