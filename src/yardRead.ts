/**
 * @file A scout's visit to a shipyard leaves its prices stored (meta#518): the game lists them only while a ship is there.
 * One forced read in the step that reads the market, one game call. Best effort: a failure never holds the scout.
 */
import { logFailure } from "./failureDetail";
import type { GameReads, WaypointSummary } from "./gameClients";
import { isMarketplace } from "./refuelPoints";


export const systemOf = (waypoint: string): string => waypoint.split("-").slice(0, 2).join("-");

/** What the stored waypoint says is here; where it cannot be read, a market and no yard, as before there were yards. */
export async function placeAt(clients: GameReads, waypoint: string): Promise<{ market: boolean; yard: boolean }> {
  let stored: WaypointSummary | undefined;
  try {
    stored = (await clients.getStoredWaypoints(systemOf(waypoint)))?.find((w) => w.symbol === waypoint);
  } catch (err) {
    logFailure("yard_read_error", err);
  }
  if (stored === undefined) return { market: true, yard: false };
  const yard = stored.traits.some((t) => t.symbol === "SHIPYARD");
  return { market: !yard || isMarketplace(stored), yard };
}

export async function readYard(clients: GameReads, waypoint: string): Promise<void> {
  try {
    await clients.getFreshShipyard(waypoint);
  } catch (err) {
    logFailure("yard_read_error", err);
  }
}
