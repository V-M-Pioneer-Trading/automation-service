/**
 * @file A construction site as a project of its system (meta#588): what it needs, where that is sold, the least it costs,
 * what was supplied lately and how many ships the operator set on it. The read uses stored data only, never the game.
 */

import type { Pool, PoolClient } from "pg";
import type { Clock } from "./clock";
import { leavingMembers, type SiteWaitingReason } from "./constructionPlan";
import { EventLog } from "./eventLog";
import type { ConstructionSite, GameReads, MarketData, WaypointSummary } from "./gameClients";
import type { MarketIntelRepo } from "./marketIntelRepo";
import type { ConstructionPhase } from "./shipTaskRepo";
import { storedRefuelPoints } from "./refuelPoints";
import { withTransaction } from "./transaction";

/** The most ships the operator may set on one site. */
export const MAX_CONSTRUCTION_SHIPS = 5;
/** "What was supplied in the last hours": how many hours. */
export const SUPPLY_WINDOW_HOURS = 6;

/**
 * Holds the system's number for the transaction. Who also locks a ship's row takes this first (`setShips` locks the
 * number, then members' rows).
 */
export async function lockNumber(db: PoolClient, systemSymbol: string): Promise<void> {
  await db.query("SELECT 1 FROM construction_setting WHERE system_symbol = $1 FOR UPDATE", [systemSymbol]);
}

/** The waypoint a system's project is about: the first by symbol, though a system has one (its jump gate). */
export const siteOf = (waypoints: WaypointSummary[]): WaypointSummary | undefined =>
  waypoints.filter((w) => w.isUnderConstruction === true).sort((a, b) => a.symbol.localeCompare(b.symbol))[0];

/**
 * Units supplied between `since` and the project's `readAt`. `since` is the start of the 6 hour window where the count
 * there is known; else the last time the count before the rise was seen (older than the window, after a gap), or the
 * first time the site was seen.
 */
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
      await client.query("UPDATE construction_setting SET ships = $2, ended_reason = NULL WHERE system_symbol = $1", [systemSymbol, ships]);
      await new EventLog(client, this.clock).append("construction_ships_changed", { systemSymbol, from, to: ships, actor });
      // Members between two cycles that have no place any more leave at once: the last by symbol first.
      await client.query(
        `UPDATE ship_task SET construction_site = NULL WHERE ship_symbol IN (
           SELECT ship_symbol FROM (
             SELECT ship_symbol, asteroid_waypoint IS NULL AND contract_id IS NULL AS idle, row_number() OVER (
               PARTITION BY construction_site ORDER BY asteroid_waypoint IS NULL AND contract_id IS NULL, ship_symbol) AS place
             FROM ship_task WHERE starts_with(construction_site, $1) AND NOT manual) members
           WHERE idle AND place > $2)`,
        [`${systemSymbol}-`, ships]
      );
    });
  }

  /**
   * `construction_ended` (meta#589), once: again only after a new number, or once the material could be brought again
   * (`open`). The members between two cycles go back to the planner with it.
   */
  async markEnded(systemSymbol: string, waypoint: string, ended: "complete" | "no-seller" | "open"): Promise<void> {
    if (ended === "open") {
      await this.pool.query("UPDATE construction_setting SET ended_reason = NULL WHERE system_symbol = $1 AND ended_reason IS NOT NULL", [systemSymbol]);
      return;
    }
    await withTransaction(this.pool, async (client) => {
      const { rowCount } = await client.query(
        "UPDATE construction_setting SET ended_reason = $2 WHERE system_symbol = $1 AND ships > 0 AND ended_reason IS DISTINCT FROM $2",
        [systemSymbol, ended]
      );
      if (rowCount !== 1) return;
      await new EventLog(client, this.clock).append("construction_ended", { systemSymbol, waypoint, reason: ended });
      await client.query("UPDATE ship_task SET construction_site = NULL WHERE construction_site = $1 AND asteroid_waypoint IS NULL AND contract_id IS NULL", [waypoint]);
    });
  }

  /**
   * Keeps each supplied count with the times of the site reads that first and last showed it. Counts only grow, so a
   * lower one than an earlier read showed starts the material over.
   */
  async record(waypoint: string, site: SiteCounts): Promise<void> {
    await withTransaction(this.pool, (client) => recordSite(client, waypoint, site));
  }

  /** The newest count kept of a material, or 0: what our own supplies showed before the stored site did (meta#589). */
  async highest(waypoint: string, tradeSymbol: string): Promise<number> {
    const { rows } = await this.pool.query<{ fulfilled: number | null }>(
      "SELECT MAX(fulfilled) AS fulfilled FROM construction_sample WHERE waypoint = $1 AND trade_symbol = $2",
      [waypoint, tradeSymbol]
    );
    return rows[0].fulfilled ?? 0;
  }

  /** When each blocked material of a site was blocked (meta#589). */
  async blocked(waypoint: string): Promise<Map<string, Date>> {
    const { rows } = await this.pool.query<{ trade_symbol: string; refused_at: Date }>(
      "SELECT trade_symbol, refused_at FROM construction_block WHERE waypoint = $1",
      [waypoint]
    );
    return new Map(rows.map((r) => [r.trade_symbol, r.refused_at]));
  }

  /**
   * The site's members (meta#589), by symbol: every ship at work, and those between two cycles as far as the number
   * still has a place for them.
   */
  async workers(waypoint: string, number: number): Promise<ConstructionWorker[]> {
    const { rows } = await this.pool.query<{ ship_symbol: string; working: boolean; phase: string; trade_symbol: string; construction_units: number | null }>(
      `SELECT ship_symbol, task_kind = 'construction' AS working, phase, trade_symbol, construction_units FROM ship_task
        WHERE construction_site = $1 AND NOT manual ORDER BY ship_symbol`,
      [waypoint]
    );
    const leaving = new Set(leavingMembers(rows.map((r) => ({ shipSymbol: r.ship_symbol, working: r.working, loaded: false })), number));
    return rows
      .filter((r) => r.working || !leaving.has(r.ship_symbol))
      .map((r) => ({
        shipSymbol: r.ship_symbol,
        phase: r.working ? (r.phase as ConstructionPhase) : null,
        tradeSymbol: r.working ? r.trade_symbol : null,
        units: r.working ? r.construction_units : null,
      }));
  }

  /** `takenByOthers`, for a ship that has none of them. */
  async taken(waypoint: string, tradeSymbol: string): Promise<number> {
    return takenByOthers(this.pool, waypoint, tradeSymbol, null);
  }

  /** Every site a count was ever kept of. */
  async sites(): Promise<string[]> {
    const { rows } = await this.pool.query<{ waypoint: string }>("SELECT DISTINCT waypoint FROM construction_sample ORDER BY waypoint");
    return rows.map((r) => r.waypoint);
  }

  /**
   * `fulfilled` now, less the newest count first seen at or before the window began (or the first ever seen). Null where
   * that is the count now and nobody saw it within the window: nothing is known of the window then.
   */
  async supplied(waypoint: string, tradeSymbol: string, fulfilled: number, windowStart: Date): Promise<ConstructionSupplied | null> {
    const { rows } = await this.pool.query<{ fulfilled: number; read_at: Date; seen_at: Date }>(
      "SELECT fulfilled, read_at, seen_at FROM construction_sample WHERE waypoint = $1 AND trade_symbol = $2 ORDER BY read_at, fulfilled",
      [waypoint, tradeSymbol]
    );
    if (rows.length === 0) return null;
    const before = rows.filter((r) => r.read_at <= windowStart).pop();
    if (before === undefined) return { units: Math.max(0, fulfilled - rows[0].fulfilled), since: rows[0].read_at.toISOString() };
    const watched = before.seen_at >= windowStart;
    if (!watched && before.fulfilled >= fulfilled) return null;
    return { units: Math.max(0, fulfilled - before.fulfilled), since: (watched ? windowStart : before.seen_at).toISOString() };
  }
}

export type SiteCounts = Pick<ConstructionSite, "readAt" | "materials">;

/** `ConstructionRepo.record`, on a client of the caller's transaction. */
export async function recordSite(client: PoolClient, waypoint: string, site: SiteCounts): Promise<void> {
  const values = [waypoint, site.materials.map((m) => m.tradeSymbol), site.materials.map((m) => m.fulfilled), site.readAt];
  await client.query(
    `DELETE FROM construction_sample s USING construction_sample higher, unnest($2::text[], $3::int[]) AS m(symbol, fulfilled)
     WHERE s.waypoint = $1 AND s.trade_symbol = m.symbol AND higher.waypoint = $1 AND higher.trade_symbol = m.symbol
       AND higher.fulfilled > m.fulfilled AND higher.seen_at < $4`,
    values
  );
  await client.query(
    `INSERT INTO construction_sample AS s (waypoint, trade_symbol, fulfilled, read_at, seen_at)
     SELECT $1, symbol, fulfilled, $4, $4 FROM unnest($2::text[], $3::int[]) AS m(symbol, fulfilled)
     ON CONFLICT (waypoint, trade_symbol, fulfilled) DO UPDATE
       SET read_at = LEAST(s.read_at, EXCLUDED.read_at), seen_at = GREATEST(s.seen_at, EXCLUDED.seen_at)`,
    values
  );
  // A finished site has no members between cycles (meta#589); a ship at work finds out by itself.
  if (site.materials.length > 0 && site.materials.every((m) => m.fulfilled >= m.required)) {
    await client.query("UPDATE ship_task SET construction_site = NULL WHERE construction_site = $1 AND asteroid_waypoint IS NULL AND contract_id IS NULL", [waypoint]);
  }
}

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

/** The material is not bought for this site until the site is read after `at` (meta#589). */
export async function blockMaterial(db: Pool | PoolClient, waypoint: string, tradeSymbol: string, at: Date): Promise<void> {
  await db.query(
    `INSERT INTO construction_block (waypoint, trade_symbol, refused_at) VALUES ($1, $2, $3)
     ON CONFLICT (waypoint, trade_symbol) DO UPDATE SET refused_at = EXCLUDED.refused_at`,
    [waypoint, tradeSymbol, at]
  );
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
  await client.query("DELETE FROM construction_block");
  await client.query("UPDATE ship_task SET construction_site = NULL WHERE construction_site IS NOT NULL");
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

/** A ship of a site (meta#589). Between two cycles, waiting for the next one, the last three are null. */
export interface ConstructionWorker {
  shipSymbol: string;
  phase: ConstructionPhase | null;
  /** The material it brings. */
  tradeSymbol: string | null;
  /** Units of it this cycle still means to bring, those aboard included. */
  units: number | null;
}

export interface ConstructionMaterial {
  /** Not bought since then, until the site is read again: the site refused it, or a supply may be missing from its count. */
  blockedSince: string | null;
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
  /** Null when nobody read the site within the last 6 hours. */
  supplied: ConstructionSupplied | null;
}

export interface ConstructionProject {
  /** The ships set to it (meta#589). */
  workers: ConstructionWorker[];
  /**
   * Why a place stays empty: the site was not read (or must be read again), no material left has a seller, the money
   * above the reserve floor does not cover a load and one batch, or no ship can take it. Null with every place taken, with all that is left
   * on its way, with the number at 0, or where it cannot be told.
   */
  waitingFor: SiteWaitingReason | null;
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
  /** Why places of a system's site stay empty (meta#589); unset, the read says nothing of it. */
  waitingFor?: (systemSymbol: string) => Promise<SiteWaitingReason | null>;
}

/** The cheapest priced offer of a good; a tie goes to the first market symbol. */
export function cheapestOf(priced: MarketData[], tradeSymbol: string): { waypoint: string; price: number } | undefined {
  return priced
    .flatMap((market) => {
      const good = market.tradeGoods?.find((g) => g.symbol === tradeSymbol);
      return good === undefined ? [] : [{ waypoint: market.symbol, price: good.purchasePrice }];
    })
    .sort((a, b) => a.price - b.price || a.waypoint.localeCompare(b.waypoint))[0];
}

/** Stored reads only; an `UpstreamCallError` is the caller's to answer. Keeps the counts it sees (`record`). */
export async function readConstruction({ clients, repo, marketIntel, clock, waitingFor }: ConstructionDeps, systemSymbol: string): Promise<ConstructionAnswer> {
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
  const number = await repo.ships(systemSymbol);
  const head = {
    waypoint: gate.symbol,
    type: gate.type,
    workers: await repo.workers(gate.symbol, number),
    waitingFor: number > 0 ? ((await waitingFor?.(systemSymbol)) ?? null) : null,
  };
  if (site === null) return answer({ ...head, readAt: null, materials: [], leastCost: null, notInCost: [] });

  // The market reader of this service (meta#480 moves where it reads from). A row without prices was seen from afar.
  const { rows, unread } = await storedRefuelPoints(clients, systemSymbol, waypoints);
  const priced = [...rows.values()].filter((row) => (row.tradeGoods?.length ?? 0) > 0);
  const unreadMarkets = unread.size + rows.size - priced.length;
  const readAt = new Map((await marketIntel.getAll()).map((m) => [m.waypoint, m.lastRefreshedAt.toISOString()]));
  await repo.record(gate.symbol, site);
  const blocked = await repo.blocked(gate.symbol);
  const windowStart = new Date(clock.now().getTime() - SUPPLY_WINDOW_HOURS * 3_600_000);

  const materials: ConstructionMaterial[] = [];
  for (const { tradeSymbol, required, fulfilled } of site.materials) {
    const remaining = Math.max(0, required - fulfilled);
    const offer = cheapestOf(priced, tradeSymbol);
    const state = offer !== undefined ? "sold" : unreadMarkets > 0 ? "unknown" : "no-seller";
    const since = blocked.get(tradeSymbol);
    materials.push({
      blockedSince: since !== undefined && since.getTime() >= Date.parse(site.readAt) ? since.toISOString() : null,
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
