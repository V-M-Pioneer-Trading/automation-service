/**
 * @file Keeps the stored construction site fresh while ships are set on it (meta#588), and keeps the supplied counts of
 * the sites it knows. The site's refresh is one game call, made with this service's machine token, which st-gateway
 * queues as background, its lowest lane.
 */

import type { AutopilotState } from "./autopilotState";
import type { Clock } from "./clock";
import { siteOf, type ConstructionRepo } from "./construction";
import type { UnlabelledClients } from "./gameClients";
import { IntervalLoop } from "./intervalLoop";

/** How often the loop looks. Its stored reads cost no game call. */
export const CONSTRUCTION_TICK_MS = 60_000;
/** The least time between two game reads of one system's site, and the age from which a stored one is read again. */
export const SITE_REFRESH_INTERVAL_MS = 5 * 60_000;

export interface ConstructionKeeperDeps {
  clients: UnlabelledClients;
  repo: ConstructionRepo;
  state: AutopilotState;
  clock: Clock;
  /** Container log. `console` in production. */
  log?: (line: string) => void;
}

export class ConstructionKeeper {
  private readonly loop = new IntervalLoop(CONSTRUCTION_TICK_MS, () => this.tick());
  /** When each system's site was last asked from the game, whatever the answer. */
  private readonly attempted = new Map<string, number>();
  /** What fails now: one line when it starts, one when it ends. */
  private readonly failing = new Set<string>();

  constructor(private readonly deps: ConstructionKeeperDeps) {}

  start(): void {
    this.loop.start();
  }

  stop(): Promise<void> {
    return this.loop.stop();
  }

  forceTick(): Promise<void> {
    return this.loop.runOnce();
  }

  private async tick(): Promise<void> {
    const { repo, clients } = this.deps;
    // Supplies by hand at 0 ships still count: the stored site of every site seen, no game call.
    for (const waypoint of await repo.sites()) {
      await this.guarded(`stored site ${waypoint}`, async () => {
        const { site } = await clients.getStoredConstruction(waypoint);
        if (site !== null) await repo.record(waypoint, site);
        return true;
      });
    }
    for (const system of await repo.systemsWithShips()) {
      await this.guarded(`site of ${system}`, () => this.refresh(system));
    }
  }

  /** True when it asked the game and was answered. */
  private async refresh(system: string): Promise<boolean> {
    const { repo, clients, clock } = this.deps;
    const now = clock.now().getTime();
    const last = this.attempted.get(system);
    if (!this.mayRead() || (last !== undefined && now - last < SITE_REFRESH_INTERVAL_MS)) return false;
    const gate = siteOf((await clients.getStoredWaypoints(system)) ?? []);
    if (gate === undefined) return false;
    const { site } = await clients.getStoredConstruction(gate.symbol);
    // A supply or the operator's own read may have refreshed it.
    if (site !== null && now - Date.parse(site.readAt) < SITE_REFRESH_INTERVAL_MS) return false;
    // Again right before the game call: a pause or abort may have landed during the reads.
    if (!this.mayRead()) return false;
    this.attempted.set(system, now);
    const fresh = await clients.refreshConstructionSite(gate.symbol);
    if (fresh.site !== null) await repo.record(gate.symbol, fresh.site);
    return true;
  }

  /** Armed, in Live or Shadow: never while paused, aborted or disarmed. */
  private mayRead(): boolean {
    return this.deps.state.getStatus() === "armed";
  }

  /**
   * A failure here (a 403 until the machine token may refresh, an outage) says nothing about a ship: no event, no
   * failure counter, only the container log, once per spell. `work` answers whether it got through to what it reads:
   * a round that only waited ends no spell.
   */
  private async guarded(what: string, work: () => Promise<boolean>): Promise<void> {
    const log = this.deps.log ?? ((line: string) => { console.log(line); });
    try {
      if ((await work()) && this.failing.delete(what)) log(`construction: ${what}: recovered`);
    } catch (err) {
      if (this.failing.has(what)) return;
      this.failing.add(what);
      log(`construction: WARN ${what} not read (${err instanceof Error ? err.message : "error"}); retrying quietly`);
    }
  }
}
