/** @file The `ConstructionGuard` of one ship's step (meta#589): stored data and our own tables, never the game. */

import type { Pool, PoolClient } from "pg";
import type { Clock } from "./clock";
import { blockMaterial, ConstructionRepo } from "./construction";
import type { ConstructionGuard, SiteFacts } from "./constructionActions";
import type { ContractRepo } from "./contractRepo";
import type { GameClients, ShipSnapshot } from "./gameClients";
import type { ShipTask } from "./shipTaskRepo";
import { heldOf } from "./tradeNote";
import { withTransaction } from "./transaction";

export interface ConstructionStep {
  pool: Pool;
  clock: Clock;
  clients: GameClients;
  contracts: ContractRepo;
  task: ShipTask;
  ship: ShipSnapshot;
  fleet: readonly ShipSnapshot[];
  fuelPrice?: () => Promise<number>;
}

/** A waypoint's system: its symbol without the last part. */
const systemOf = (waypoint: string): string => waypoint.split("-").slice(0, 2).join("-");

/**
 * The units of a material other ships still mean to bring, or have sent without an answer. The second stay counted after
 * their ship left the site, until the trade gate settles its note (meta#606): then the count or a block shows them.
 */
export async function takenByOthers(db: Pool | PoolClient, waypoint: string, tradeSymbol: string, shipSymbol: string | null): Promise<number> {
  const { rows } = await db.query<{ taken: string }>(
    `SELECT COALESCE(SUM(GREATEST(
       CASE WHEN construction_site = $1 AND trade_symbol = $2 AND task_kind = 'construction' THEN construction_units END,
       CASE WHEN trade_note->>'action' = 'supply' AND trade_note->>'waypoint' = $1 AND trade_note->>'good' = $2
         AND NOT (trade_note->>'answered')::boolean THEN (trade_note->>'units')::int END
     )), 0) AS taken FROM ship_task WHERE ship_symbol IS DISTINCT FROM $3`,
    [waypoint, tradeSymbol, shipSymbol]
  );
  return Number(rows[0].taken);
}

export function constructionGuard(step: ConstructionStep): ConstructionGuard {
  const { pool, clock, clients, task, ship, fleet } = step;
  const repo = new ConstructionRepo(pool, clock);
  const waypoint = task.destinationWaypoint ?? "";
  const tradeSymbol = task.tradeSymbol ?? "";

  /**
   * The ships that leave a lowered number: those with nothing of their material aboard first, then by symbol from the
   * end. Only ships with a construction task count.
   */
  async function excess(): Promise<boolean> {
    const number = await repo.ships(systemOf(waypoint));
    const { rows } = await pool.query<{ ship_symbol: string; trade_symbol: string }>(
      "SELECT ship_symbol, trade_symbol FROM ship_task WHERE construction_site = $1 AND task_kind = 'construction' AND NOT manual",
      [waypoint]
    );
    const snapshots = new Map(fleet.map((s) => [s.symbol, s]));
    const loaded = (row: { ship_symbol: string; trade_symbol: string }): number => {
      const snapshot = row.ship_symbol === ship.symbol ? ship : snapshots.get(row.ship_symbol);
      return snapshot !== undefined && heldOf(snapshot, row.trade_symbol) > 0 ? 1 : 0;
    };
    const leaving = rows.sort((a, b) => loaded(a) - loaded(b) || b.ship_symbol.localeCompare(a.ship_symbol));
    return leaving.slice(0, Math.max(0, rows.length - number)).some((r) => r.ship_symbol === ship.symbol);
  }

  async function read(): Promise<SiteFacts> {
    const { site } = await clients.getStoredConstruction(waypoint);
    const out = await excess();
    if (site === null) return { read: false, complete: false, remaining: 0, blocked: false, excess: out };
    const material = site.materials.find((m) => m.tradeSymbol === tradeSymbol);
    // The highest count known: the stored site can be older than our own last supply.
    const fulfilled = Math.max(material?.fulfilled ?? 0, await repo.highest(waypoint, tradeSymbol));
    const { rows } = await pool.query("SELECT 1 FROM construction_block WHERE waypoint = $1 AND trade_symbol = $2 AND refused_at >= $3", [
      waypoint,
      tradeSymbol,
      site.readAt,
    ]);
    return {
      read: true,
      complete: site.isComplete,
      remaining: Math.max(0, (material?.required ?? 0) - fulfilled),
      blocked: rows.length > 0,
      excess: out,
    };
  }

  let facts: Promise<SiteFacts> | undefined;
  const once = (): Promise<SiteFacts> => (facts ??= read());

  return {
    facts: once,
    reserve: async (want, price) => {
      const { remaining } = await once();
      return withTransaction(pool, async (client) => {
        // One ship at a time per system, so two can never take the same units.
        await client.query("SELECT 1 FROM construction_setting WHERE system_symbol = $1 FOR UPDATE", [systemOf(waypoint)]);
        const taken = await takenByOthers(client, waypoint, tradeSymbol, ship.symbol);
        const units = Math.max(0, Math.min(want, remaining - taken));
        await client.query("UPDATE ship_task SET construction_units = $2, construction_price = $3 WHERE ship_symbol = $1", [
          ship.symbol,
          units,
          price,
        ]);
        return units;
      });
    },
    committed: async () =>
      step.contracts.committedSpend(
        fleet.filter((s) => s.symbol !== ship.symbol),
        (await step.fuelPrice?.()) ?? 0
      ),
    block: () => blockMaterial(pool, waypoint, tradeSymbol, clock.now()),
  };
}
