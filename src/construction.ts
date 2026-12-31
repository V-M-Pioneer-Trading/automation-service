/**
 * @file A construction site as a project of its system (meta#588): what it needs, where that is sold, the least it costs,
 * what was supplied lately and how many ships the operator set on it. The read uses stored data only, never the game.
 */

import type { Pool, PoolClient } from "pg";
import type { Clock } from "./clock";
import { EventLog } from "./eventLog";
import type { ConstructionSite, GameReads, MarketData, WaypointSummary } from "./gameClients";
import type { MarketIntelRepo } from "./marketIntelRepo";
import { storedRefuelPoints } from "./refuelPoints";
import { withTransaction } from "./transaction";

/** The most ships the operator may set on one site. */
export const MAX_CONSTRUCTION_SHIPS = 5;
/** "What was supplied in the last hours": how many hours. */
export const SUPPLY_WINDOW_HOURS = 6;

/** The waypoint a system's project is about: the first by symbol, though a system has one (its jump gate). */
export const siteOf = (waypoints: WaypointSummary[]): WaypointSummary | undefined =>
  waypoints.filter((w) => w.isUnderConstruction === true).sort((a, b) => a.symbol.localeCompare(b.symbol))[0];

/** Units supplied since `since`: the start of the window, or later where the site was first seen later. */
export interface ConstructionSupplied {
  units: number;
  since: string;
}

export class ConstructionRepo {
  constructor(private pool: Pool, private clock: Clock) {}

  async ships(systemSymbol: string): Promise<number> {
    const { rows } = await this.pool.query<{ ships: number }>("SELECT ships FROM construction_setting WHERE system_symbol = $1", [systemSymbol]);
    return rows[0]?.ships ?? 0;
  }

  async systemsWithShips(): Promise<string[]> {
    const { rows } = await this.pool.query<{ system_symbol: string }>("SELECT system_symbol FROM construction_setting WHERE ships > 0 ORDER BY system_symbol");
    return rows.map((r) => r.system_symbol);
  }

  /** Stores the number and, only when it changes, its event, in one transaction. */
  async setShips(systemSymbol: string, ships: number, actor: string | null): Promise<void> {
    await withTransaction(this.pool, async (client) => {
      // The row first, so that two first writes of a system take turns on its lock.
      await client.query("INSERT INTO construction_setting (system_symbol, ships) VALUES ($1, 0) ON CONFLICT DO NOTHING", [systemSymbol]);
      const { rows } = await client.query<{ ships: number }>("SELECT ships FROM construction_setting WHERE system_symbol = $1 FOR UPDATE", [systemSymbol]);
      const from = rows[0].ships;
      if (from === ships) return;
      await client.query("UPDATE construction_setting SET ships = $2 WHERE system_symbol = $1", [systemSymbol, ships]);
      await new EventLog(client, this.clock).append("construction_ships_changed", { systemSymbol, from, to: ships, actor });
    });
  }

  /** Keeps each supplied count with the time of the site read that first showed it. */
  async record(waypoint: string, site: Pick<ConstructionSite, "readAt" | "materials">): Promise<void> {
    await this.pool.query(
      `INSERT INTO construction_sample (waypoint, trade_symbol, fulfilled, read_at)
       SELECT $1, symbol, fulfilled, $4 FROM unnest($2::text[], $3::int[]) AS m(symbol, fulfilled)
       ON CONFLICT DO NOTHING`,
      [waypoint, site.materials.map((m) => m.tradeSymbol), site.materials.map((m) => m.fulfilled), site.readAt]
    );
  }

  /** Every site a count was ever kept of. */
  async sites(): Promise<string[]> {
    const { rows } = await this.pool.query<{ waypoint: string }>("SELECT DISTINCT waypoint FROM construction_sample ORDER BY waypoint");
    return rows.map((r) => r.waypoint);
  }

  /** `fulfilled` now, less what it was when the window began (or when first seen, if that was later). */
  async supplied(waypoint: string, tradeSymbol: string, fulfilled: number, windowStart: Date): Promise<ConstructionSupplied | null> {
    const { rows } = await this.pool.query<{ fulfilled: number; read_at: Date }>(
      "SELECT fulfilled, read_at FROM construction_sample WHERE waypoint = $1 AND trade_symbol = $2 ORDER BY fulfilled",
      [waypoint, tradeSymbol]
    );
    if (rows.length === 0) return null;
    const before = rows.filter((r) => r.read_at <= windowStart).pop();
    const base = before ?? rows[0];
    return { units: Math.max(0, fulfilled - base.fulfilled), since: (before === undefined ? base.read_at : windowStart).toISOString() };
  }
}

/** After a game reset (universeReset.ts), in its transaction: every number back to 0, and the old counts dropped. */
export async function resetConstruction(client: PoolClient, clock: Clock): Promise<void> {
  const { rows } = await client.query<{ system_symbol: string; ships: number }>(
    "SELECT system_symbol, ships FROM construction_setting WHERE ships > 0 ORDER BY system_symbol FOR UPDATE"
  );
  const events = new EventLog(client, clock);
  for (const row of rows) {
    await events.append("construction_ships_changed", { systemSymbol: row.system_symbol, from: row.ships, to: 0, actor: null, reason: "universe_reset" });
  }
  await client.query("DELETE FROM construction_setting");
  await client.query("DELETE FROM construction_sample");
}

export interface ConstructionSeller {
  waypoint: string;
  /** The stored purchase price of one unit. */
  price: number;
  /** When a ship of ours last read this market in person; null when none did. */
  readAt: string | null;
  /** The units still needed at this price. */
  leastCost: number;
}

export interface ConstructionMaterial {
  tradeSymbol: string;
  required: number;
  fulfilled: number;
  remaining: number;
  /** `sold`: in this system. `no-seller`: among the markets read, and all are. `unknown`: none found, some unread. */
  state: "sold" | "no-seller" | "unknown";
  /** Set when `sold`. */
  seller: ConstructionSeller | null;
  /** Set when `unknown`: how many markets of the system have no stored prices. */
  unreadMarkets: number | null;
  /** Null before the first count was kept. */
  supplied: ConstructionSupplied | null;
}

export interface ConstructionProject {
  waypoint: string;
  /** What it builds: the waypoint's type. */
  type: string;
  /** When the stored site was read; null when nobody read it, and then there are no numbers. */
  readAt: string | null;
  materials: ConstructionMaterial[];
  leastCost: number | null;
  /** Materials still needed that `leastCost` leaves out, having no seller. */
  notInCost: string[];
}

export interface ConstructionAnswer {
  systemSymbol: string;
  /** False when the system's waypoints are not stored: whether it has a site is then not known. */
  systemStored: boolean;
  /** Ships set to work on the site, 0 to 5. */
  ships: number;
  /** Null in a system without a site. */
  project: ConstructionProject | null;
}

export interface ConstructionDeps {
  clients: GameReads;
  repo: ConstructionRepo;
  marketIntel: MarketIntelRepo;
  clock: Clock;
}

/** The cheapest priced offer of a good; a tie goes to the first market symbol. */
function cheapestOf(priced: MarketData[], tradeSymbol: string): { waypoint: string; price: number } | undefined {
  return priced
    .flatMap((market) => {
      const good = market.tradeGoods?.find((g) => g.symbol === tradeSymbol);
      return good === undefined ? [] : [{ waypoint: market.symbol, price: good.purchasePrice }];
    })
    .sort((a, b) => a.price - b.price || a.waypoint.localeCompare(b.waypoint))[0];
}

/** Stored reads only; an `UpstreamCallError` is the caller's to answer. Keeps the counts it sees (`record`). */
export async function readConstruction({ clients, repo, marketIntel, clock }: ConstructionDeps, systemSymbol: string): Promise<ConstructionAnswer> {
  const waypoints = await clients.getStoredWaypoints(systemSymbol);
  const gate = siteOf(waypoints ?? []);
  const answer = async (project: ConstructionProject | null): Promise<ConstructionAnswer> => ({
    systemSymbol,
    systemStored: waypoints !== null,
    ships: await repo.ships(systemSymbol),
    project,
  });
  if (waypoints === null || gate === undefined) return answer(null);

  // The other services are asked first, Postgres after them (the read queue holds one of each at a time).
  const { site } = await clients.getStoredConstruction(gate.symbol);
  const head = { waypoint: gate.symbol, type: gate.type };
  if (site === null) return answer({ ...head, readAt: null, materials: [], leastCost: null, notInCost: [] });

  // The market reader of this service (meta#480 moves where it reads from). A row without prices was seen from afar.
  const { rows, unread } = await storedRefuelPoints(clients, waypoints);
  const priced = [...rows.values()].filter((row) => (row.tradeGoods?.length ?? 0) > 0);
  const unreadMarkets = unread.size + rows.size - priced.length;
  const readAt = new Map((await marketIntel.getAll()).map((m) => [m.waypoint, m.lastRefreshedAt.toISOString()]));
  await repo.record(gate.symbol, site);
  const windowStart = new Date(clock.now().getTime() - SUPPLY_WINDOW_HOURS * 3_600_000);

  const materials: ConstructionMaterial[] = [];
  for (const { tradeSymbol, required, fulfilled } of site.materials) {
    const remaining = Math.max(0, required - fulfilled);
    const offer = cheapestOf(priced, tradeSymbol);
    const state = offer !== undefined ? "sold" : unreadMarkets > 0 ? "unknown" : "no-seller";
    materials.push({
      tradeSymbol,
      required,
      fulfilled,
      remaining,
      state,
      seller: offer === undefined ? null : { ...offer, readAt: readAt.get(offer.waypoint) ?? null, leastCost: remaining * offer.price },
      unreadMarkets: state === "unknown" ? unreadMarkets : null,
      supplied: await repo.supplied(gate.symbol, tradeSymbol, fulfilled, windowStart),
    });
  }
  return answer({
    ...head,
    readAt: site.readAt,
    materials,
    leastCost: materials.reduce((sum, m) => sum + (m.seller?.leastCost ?? 0), 0),
    notInCost: materials.filter((m) => m.seller === null && m.remaining > 0).map((m) => m.tradeSymbol),
  });
}
