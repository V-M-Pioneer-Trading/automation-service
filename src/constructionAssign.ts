/** @file Writes a construction cycle on a ship (meta#589): the one way, for the press in Shadow and the walk in Live. */

import type { PoolClient } from "pg";
import type { Clock } from "./clock";
import { startConstructionTask } from "./constructionTask";
import { EventLog } from "./eventLog";
import type { ShipSnapshot } from "./gameClients";
import type { ShipTask } from "./shipTaskRepo";

export interface ConstructionOrder {
  tradeSymbol: string;
  /** Null where nothing is to be bought and no seller is known. */
  market: string | null;
  units: number;
  estimatedCost: number;
}

/**
 * The task to save, or null where the number has no place left. Under the lock of the system's number, so that it cannot
 * change between the check and the write; the caller holds the ship's row. The units are checked again before every
 * purchase.
 */
export async function beginConstruction(
  client: PoolClient,
  clock: Clock,
  task: ShipTask,
  site: string,
  order: ConstructionOrder,
  ship: ShipSnapshot
): Promise<ShipTask | null> {
  const { rows } = await client.query<{ ships: number }>("SELECT ships FROM construction_setting WHERE system_symbol = $1 FOR UPDATE", [
    ship.nav.systemSymbol,
  ]);
  const working = await client.query(
    "SELECT 1 FROM ship_task WHERE construction_site = $1 AND task_kind = 'construction' AND NOT manual AND ship_symbol <> $2",
    [site, task.shipSymbol]
  );
  if (working.rows.length >= (rows.at(0)?.ships ?? 0)) return null;
  const { tradeSymbol, market, units, estimatedCost } = order;
  await new EventLog(client, clock).append("construction_assigned", { shipSymbol: task.shipSymbol, waypoint: site, tradeSymbol, market, units });
  const price = units > 0 ? estimatedCost / units : 0;
  return startConstructionTask(task, { site, tradeSymbol, market, units, price }, ship);
}
