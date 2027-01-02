import type { Pool, PoolClient, QueryResultRow } from "pg";
import type { AutopilotState } from "./autopilotState";
import type { Clock } from "./clock";
import type { ShipSnapshot } from "./gameClients";
import type { KnobValues } from "./knobs";
import type { MarketIntelRepo } from "./marketIntelRepo";
import type { ShipTask, ShipTaskRepo } from "./shipTaskRepo";
import { isIdle } from "./shipTaskRepo";
import type { EventLog } from "./eventLog";
import {
  legacyErrorTextRemoved,
  REPEATED_DENIED_ANOMALY,
  REPEATED_DENIED_EVENT,
  CONSTRUCTION_LEFTOVER,
  REFUEL_REFUSED,
  TRADE_UNCLEAR_ANOMALY,
  TRADE_UNCLEAR_EVENT,
  TRADE_LOSS,
} from "./fleetEvents";
import { logFailure } from "./failureDetail";

/**
 * Every anomaly type the service emits. Plain string literals (not `typeof` the emitters' constants):
 * tsoa writes this union into `openapi.json`, so a consumer's wording table can be checked against it.
 * A new emitter cannot compile without extending it.
 */
export type AnomalyType =
  | "ship_idle"
  | "earnings_stalled"
  | "repeated_denied"
  | "trade_unclear"
  | "trade_loss"
  | "construction_leftover"
  | "refuel_refused"
  | "consecutive_failures"
  | "error_rate"
  | "market_stale"
  | "copy_difference"
  | "autopilot_resumed_in_shadow"
  | "ship_condition_low";

export interface Anomaly {
  id: string;
  type: AnomalyType;
  dedupeKey: string;
  detectedAt: string;
  detail: Record<string, unknown>;
  deliveredAt: string | null;
  deliveryAttempts: number;
}

/** A candidate anomaly a check has detected this tick, not yet persisted or deduped. */
export interface AnomalyCandidate {
  type: AnomalyType;
  dedupeKey: string;
  detail: Record<string, unknown>;
}

export const MARKET_ACTIVE_USE_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/**
 * What `profit_drop` judges in one hour of agent-service's ledger (meta#476): the autopilot's own money, so net less
 * what was traded by hand and what nothing says. Null for an hour the ledger does not cover. Throws on any other shape:
 * a renamed field would otherwise read as `NaN`, pass every comparison and fire.
 */
function autopilotNet(bucket: unknown): number | null {
  const { covered, money } = bucket as { covered?: unknown; money?: Record<string, unknown> | null };
  if (typeof covered !== "boolean") throw new Error("an earnings bucket without `covered`");
  if (!covered) return null;
  const figure = (name: string): number => {
    const value = money?.[name];
    if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`an earnings bucket without a number in \`money.${name}\``);
    return value;
  };
  return figure("net") - figure("byHandNet") - figure("unattributedNet");
}

export const SHIP_CONDITION_ANOMALY = "ship_condition_low";

const SHIP_PARTS = ["frame", "reactor", "engine"] as const;

const ANOMALY_SELECT = "SELECT id, type, dedupe_key, detected_at, detail, delivered_at, delivery_attempts FROM anomaly";

export class AnomalyRepo {
  // Pool | PoolClient so a restart can record its anomaly inside the same
  // transaction as the state it downgraded (autopilotLifecycle.ts).
  constructor(private pool: Pool | PoolClient, private clock: Clock) {}

  /** Most recent anomaly recorded for a dedupe key, or null if this key has never fired. */
  async latestForKey(dedupeKey: string): Promise<Anomaly | null> {
    const { rows } = await this.pool.query<AnomalyRow>(`${ANOMALY_SELECT} WHERE dedupe_key = $1 ORDER BY detected_at DESC LIMIT 1`, [dedupeKey]);
    return rows.length === 0 ? null : rowToAnomaly(rows[0]);
  }

  async record(candidate: AnomalyCandidate): Promise<Anomaly> {
    const { rows } = await this.pool.query<AnomalyRow>(
      `INSERT INTO anomaly (type, dedupe_key, detected_at, detail) VALUES ($1, $2, $3, $4)
       RETURNING id, type, dedupe_key, detected_at, detail, delivered_at, delivery_attempts`,
      [candidate.type, candidate.dedupeKey, this.clock.now(), candidate.detail]
    );
    return rowToAnomaly(rows[0]);
  }

  async markDelivered(id: string): Promise<void> {
    await this.pool.query(`UPDATE anomaly SET delivered_at = $2, delivery_attempts = delivery_attempts + 1 WHERE id = $1`, [
      id,
      this.clock.now(),
    ]);
  }

  async incrementDeliveryAttempts(id: string): Promise<void> {
    await this.pool.query(`UPDATE anomaly SET delivery_attempts = delivery_attempts + 1 WHERE id = $1`, [id]);
  }

  /**
   * Anomalies detected at or after `detectedSince` that were persisted but
   * never successfully delivered, oldest first, that still have delivery
   * budget left.
   *
   * Recording before delivering means a webhook outage can't lose the record —
   * but nothing ever came back for it, so the page was lost anyway while the
   * row sat safely in Postgres looking fine. Dedupe made it worse: once the
   * condition cleared, no re-fire would ever replace the missed page.
   */
  async listUndelivered(maxRounds: number, limit: number, detectedSince: Date): Promise<Anomaly[]> {
    const { rows } = await this.pool.query<AnomalyRow>(
      // delivery_attempts counts *rounds* — one per deliver() call, each of
      // which retries internally — not individual HTTP requests.
      `${ANOMALY_SELECT} WHERE delivered_at IS NULL AND delivery_attempts < $1 AND detected_at >= $3
       ORDER BY detected_at ASC LIMIT $2`,
      [maxRounds, limit, detectedSince]
    );
    return rows.map(rowToAnomaly);
  }

  /** Anomalies detected at or after `since`, newest first — feeds the digest endpoint. */
  async listSince(since: Date, limit: number): Promise<Anomaly[]> {
    const { rows } = await this.pool.query<AnomalyRow>(`${ANOMALY_SELECT} WHERE detected_at >= $1 ORDER BY detected_at DESC LIMIT $2`, [since, limit]);
    return rows.map(rowToAnomaly);
  }
}

interface AnomalyRow extends QueryResultRow {
  id: string | number;
  type: string;
  dedupe_key: string;
  detected_at: Date;
  detail: Record<string, unknown>;
  delivered_at: Date | null;
  delivery_attempts: number;
}

function rowToAnomaly(row: AnomalyRow): Anomaly {
  return {
    id: String(row.id),
    // Cast: rows of the retired `credits_flat`/`profit_drop` types may still exist; the digest window is at most 7 days, so none outlives it.
    type: row.type as AnomalyType,
    dedupeKey: row.dedupe_key,
    detectedAt: row.detected_at.toISOString(),
    detail: legacyErrorTextRemoved(row.type, row.detail),
    deliveredAt: row.delivered_at?.toISOString() ?? null,
    deliveryAttempts: row.delivery_attempts,
  };
}

interface Reason { reason: string; detail: Record<string, unknown> }

/**
 * How long a site's member without work counts as between two cycles (meta#589): the next tick gives it the next one,
 * and after a lost supply answer the site is read within five minutes. One that stands longer has stopped.
 */
const MEMBER_BETWEEN_CYCLES_MS = 10 * 60_000;

/**
 * Seven health checks, each answering a different question about the fleet:
 *
 * | Check | Question |
 * |---|---|
 * | `ship_idle` | Is a ship stuck? |
 * | `earnings_stalled` | Has the money stopped coming in? |
 * | `consecutive_failures` | Is one ship failing repeatedly? |
 * | `error_rate` | Is the fleet as a whole erroring? |
 * | `market_stale` | Are we deciding on prices that are too old? |
 * | `repeated_denied` | Is the game refusing the same call over and over? |
 * | `ship_condition_low` | Is a ship worn? |
 * | `trade_unclear` | Is a ship still waiting to learn whether its trade happened? |
 *
 * `earnings_stalled` covers two conditions that were previously separate checks
 * (`profit_drop` and `credits_flat`). They are two ways of measuring one thing —
 * a fleet that stops earning trips both, and paging twice for one problem made
 * the digest look busier than the fleet actually was. They stay separately
 * tunable and are reported in `detail.reasons`.
 *
 * Deliberately read-only and side-effect free — persistence, dedupe, and
 * webhook delivery are the caller's (AnomalyScheduler's) job, so these checks
 * stay simple functions of "what does the data say right now."
 *
 * It has no `Pool` and no `KnobRepo`. The earnings, which agent-service counts, arrive through a function it is given. It used to have a pool and a knob repo,
 * and used them to run six queries against `event_log` and eight separate
 * reads of the knob table — tables owned by `EventLog` and `KnobRepo`, whose vocabulary it therefore had to know and keep in step by
 * hand. Those modules answer the questions instead, and the thresholds arrive as
 * one snapshot, so this file contains the *judgement* (what counts as flat,
 * stale, too many) and none of the retrieval.
 */
export class AnomalyChecker {
  constructor(
    private clock: Clock,
    private state: AutopilotState,
    private marketIntel: MarketIntelRepo,
    private events: EventLog,
    /** agent-service's hourly ledger, newest hour first; null without game clients, and then `profit_drop` never fires. */
    private readEarnings: (() => Promise<unknown>) | null,
    private tasks: ShipTaskRepo
  ) {}

  /**
   * `knobs` is one snapshot, read once by the caller for the whole tick — the
   * same rule `DecisionContext` enforces for the planner, which exists so every
   * arm of a decision scores against one set of numbers.
   *
   * This used to be eight separate reads, all of them concurrent, plus a ninth
   * for the dedupe window after the checks returned. No single threshold was
   * ever read twice, so the hazard is not one alarm disagreeing with itself; it
   * is two *different* knobs coming from either side of an operator's edits.
   * The ninth read is the plainest case: a cooldown change landing while the
   * checks ran meant a tick that judged the fleet under one policy and
   * suppressed under another.
   */
  async runFleetChecks(knobs: KnobValues): Promise<AnomalyCandidate[]> {
    const now = this.clock.now();
    // Independent reads (different tables), so run them concurrently.
    const [earnings, errorRate, marketStale, repeatedDenied, tradeUnclear, leftover, losses, stranded] = await Promise.all([
      this.checkEarningsStalled(now, knobs),
      this.checkErrorRate(now, knobs),
      this.checkMarketStaleness(now, knobs),
      this.checkShipEvent(now, knobs, REPEATED_DENIED_EVENT, REPEATED_DENIED_ANOMALY),
      this.checkShipEvent(now, knobs, TRADE_UNCLEAR_EVENT, TRADE_UNCLEAR_ANOMALY),
      this.checkShipEvent(now, knobs, CONSTRUCTION_LEFTOVER, CONSTRUCTION_LEFTOVER),
      this.checkShipEvent(now, knobs, TRADE_LOSS, TRADE_LOSS),
      this.checkShipEvent(now, knobs, REFUEL_REFUSED, REFUEL_REFUSED),
    ]);
    return [earnings, errorRate, ...marketStale, ...repeatedDenied, ...tradeUnclear, ...leftover, ...losses, ...stranded].filter((c): c is AnomalyCandidate => c !== null);
  }

  /**
   * The checks about one ship (`ship_idle`, `consecutive_failures`), run by the
   * caller for each ship of the fleet (meta#198). No read: it judges the row it
   * is given, with the `knobs` snapshot of the tick.
   */
  runShipChecks(shipSymbol: string, task: ShipTask, knobs: KnobValues, ship?: ShipSnapshot): AnomalyCandidate[] {
    // A manual ship (meta#191) is the operator's: the autopilot neither expects
    // it to move nor counts its failures.
    if (task.manual) return [];
    const miningActive = this.state.getStatus() === "armed" && this.state.getMode() === "live";
    // A ship with no task is in the pool (meta#198), and one pinned with nothing to do is waiting on purpose
    // (meta#192): neither is stuck, and a page cannot help.
    const waiting = isIdle(task);
    return [
      miningActive && !waiting ? this.checkShipIdle(shipSymbol, task, this.clock.now(), knobs, ship) : null,
      // The sum, not either counter: this check's question is "has this ship
      // stopped getting anywhere", and it does not care whose fault that is.
      this.checkConsecutiveFailures(shipSymbol, task.failureCount + task.unrelatedFailureCount, knobs),
    ].filter((c): c is AnomalyCandidate => c !== null);
  }

  /**
   * "Is a ship worn?" (meta#527). The worst of frame, reactor and engine under the threshold, one problem per
   * ship. Judged for every ship of the copy, manual and without work too: it needs no task row. A part without a
   * condition is not judged. Nothing is repaired and no work changes.
   */
  checkShipCondition(ship: ShipSnapshot, knobs: KnobValues): AnomalyCandidate | null {
    const thresholdPercent = knobs["anomaly.shipConditionPercent"];
    let worst: { part: (typeof SHIP_PARTS)[number]; condition: number } | null = null;
    for (const part of SHIP_PARTS) {
      const condition = ship[part]?.condition;
      if (typeof condition === "number" && (worst === null || condition < worst.condition)) worst = { part, condition };
    }
    // Divided, not the condition multiplied: 0.29 * 100 is 28.999…, which would read as under a threshold of 29.
    if (worst === null || !(worst.condition < thresholdPercent / 100)) return null;
    return {
      type: SHIP_CONDITION_ANOMALY,
      dedupeKey: `${SHIP_CONDITION_ANOMALY}:${ship.symbol}`,
      // Whole percent, rounded down so it never reads as the threshold. The toFixed removes the float noise first.
      detail: { shipSymbol: ship.symbol, part: worst.part, conditionPercent: Math.floor(Number((worst.condition * 100).toFixed(6))), thresholdPercent },
    };
  }

  /**
   * A ship is idle when nothing has happened to it for too long. Time spent
   * inside a wait it was told to sit through — a flight, a cooldown — is not
   * idleness, so a long transit doesn't page; the clock starts when the wait
   * ends and the row still hasn't moved.
   *
   * A flight the row does not record counts too (meta#191): a ship handed back
   * mid-flight gets a task whose travel does nothing until it lands, so no
   * wait is written. The copy snapshot says when it lands (or landed), and the clock
   * starts there. Landing is not progress: once `route.arrival` has passed,
   * the usual threshold applies again.
   */
  private checkShipIdle(shipSymbol: string, task: ShipTask, now: Date, knobs: KnobValues, ship?: ShipSnapshot): AnomalyCandidate | null {
    const thresholdMinutes = knobs["anomaly.shipIdleMinutes"];
    const recorded = task.waitingUntil !== null && task.waitingUntil > task.updatedAt ? task.waitingUntil : task.updatedAt;
    // Read by hand: a copy row without `nav` must not throw, or the caller drops every ship check of the tick.
    // No status test: a snapshot that already shows the ship landed still says when, and the flight before it was not idleness.
    const nav = ship?.nav as Partial<ShipSnapshot["nav"]> | undefined;
    const landing = Date.parse(nav?.route?.arrival ?? "");
    const idleSince = landing > recorded.getTime() ? new Date(landing) : recorded;
    const idleMinutes = (now.getTime() - idleSince.getTime()) / 60_000;
    if (idleMinutes <= thresholdMinutes) return null;
    return {
      type: "ship_idle",
      dedupeKey: `ship_idle:${shipSymbol}`,
      detail: {
        shipSymbol,
        idleMinutes,
        thresholdMinutes,
        phase: task.phase,
        waitingUntil: task.waitingUntil?.toISOString() ?? null,
        pinnedKind: task.pinnedKind,
      },
    };
  }

  /**
   * "The money stopped." Three independent readings of the same underlying
   * problem, any of which is enough to fire:
   *
   *  - **profit_drop** — the autopilot's earnings of the newest hour collapsed
   *    against their own recent history (agent-service's ledger). Catches a fleet that's still working but earning less.
   *  - **credits_flat** — total credits haven't grown at all over a window.
   *    Catches a fleet that looks busy but nets nothing, which a rate compared
   *    only against itself can miss.
   *  - **no_earnings** — nothing has been sold at all for a window, while the
   *    operator's intent is that the fleet be working. Catches what the other
   *    two structurally cannot: both compare the fleet against its own recent
   *    history, so a fleet that has been dead long enough for that history to
   *    reach zero stops tripping them. This one is absolute, so it keeps
   *    firing for as long as the problem lasts.
   */
  private async checkEarningsStalled(now: Date, knobs: KnobValues): Promise<AnomalyCandidate | null> {
    // meta#589: a fleet that works on a construction site and has nothing else that earns does so as the operator asked.
    if (await this.tasks.onSiteAndNoneEarning(new Date(now.getTime() - MEMBER_BETWEEN_CYCLES_MS))) return null;
    const readings = await Promise.all([
      this.detectProfitDrop(knobs),
      this.detectCreditsFlat(now, knobs),
      this.detectNoEarnings(now, knobs),
    ]);
    const reasons = readings.filter((r): r is Reason => r !== null);
    if (reasons.length === 0) return null;
    return {
      type: "earnings_stalled",
      dedupeKey: "earnings_stalled",
      detail: { reasons: reasons.map((r) => r.reason), ...(Object.assign({}, ...reasons.map((r) => r.detail)) as Record<string, unknown>) },
    };
  }

  /** A read that fails or cannot be understood says nothing: a throw would end the tick and every other alarm with it. */
  private async detectProfitDrop(knobs: KnobValues): Promise<Reason | null> {
    if (this.readEarnings === null) return null;
    try {
      const { buckets } = (await this.readEarnings()) as { buckets?: unknown };
      if (!Array.isArray(buckets)) throw new Error("an earnings answer without `buckets`");
      const [latest, ...earlier] = buckets.map(autopilotNet);
      const history = earlier.filter((net): net is number => net !== null);
      // Not enough history, or no newest hour, to judge a drop yet.
      if (latest === null || history.length < 2) return null; // no hour at all leaves no history either
      const average = history.reduce((sum, net) => sum + net, 0) / history.length;
      const fraction = knobs["anomaly.profitDropFraction"];
      if (average <= 0 || latest >= average * fraction) return null;
      return { reason: "profit_drop", detail: { latestCreditsPerHour: latest, avg6hCreditsPerHour: average, fraction } };
    } catch (err) {
      logFailure("earnings_read_error", err);
      return null;
    }
  }

  private async detectCreditsFlat(now: Date, knobs: KnobValues): Promise<Reason | null> {
    const windowHours = knobs["anomaly.creditsFlatWindowHours"];
    const since = new Date(now.getTime() - windowHours * 60 * 60 * 1000);

    const [earliest, baseline, current] = await Promise.all([
      this.events.firstCreditsSnapshotAt(),
      this.events.creditsAt(since),
      this.events.creditsAt(now),
    ]);

    // Require snapshotting to have started before the window, not just within
    // it — otherwise a freshly-armed autopilot looks "flat" on its first tick
    // simply for lack of history, not because credits actually stalled.
    if (earliest === null || earliest > since) return null;
    if (baseline === null || current === null) return null;
    // The baseline being the most recent snapshot overall means no fresh
    // reading has landed since the window opened — "no data", not "flat".
    if (current.id === baseline.id) return null;

    const oldestCredits = baseline.credits;
    const newestCredits = current.credits;
    const netChange = newestCredits - oldestCredits;
    // meta#589: what went into a construction site is not missing income.
    if (netChange + (await this.events.constructionSpentSince(since)) > 0) return null;
    return { reason: "credits_flat", detail: { netChange, windowHours, oldestCredits, newestCredits } };
  }

  /**
   * Nothing sold for a whole window, while the autopilot is armed or paused —
   * i.e. while the operator's stated intent is that the fleet be working.
   *
   * This is the only check that asserts the *positive* condition, and it is
   * the one that covers a fleet left paused: `ship_idle` and the credits
   * snapshot both gate on armed-and-live, and `profit_drop` compares the
   * fleet only against itself, so once a dead fleet's trailing average
   * reaches zero it stops having anything to fall below. Measuring against
   * zero instead of against history means this cannot switch itself off.
   *
   * The window is measured from the last lifecycle transition as well as from
   * now, so a freshly armed fleet is given the full window to earn something
   * before it is called stalled.
   */
  private async detectNoEarnings(now: Date, knobs: KnobValues): Promise<Reason | null> {
    const status = this.state.getStatus();
    if (status !== "armed" && status !== "paused") return null;

    const windowMinutes = knobs["anomaly.noEarningsMinutes"];
    const since = new Date(now.getTime() - windowMinutes * 60_000);

    const [enteredStateAt, earnings] = await Promise.all([
      this.events.lastLifecycleTransitionAt(),
      this.events.earningsBetween(since, now),
    ]);

    // In this state for less than the window: too early to judge.
    if (enteredStateAt === null || enteredStateAt > since) return null;
    if (earnings.count > 0) return null;

    return {
      reason: "no_earnings",
      detail: {
        status,
        windowMinutes,
        lastEarnedAt: earnings.lastEarnedAt?.toISOString() ?? null,
        enteredStateAt: enteredStateAt.toISOString(),
      },
    };
  }

  /**
   * The alarms the fleet scheduler raises by an event: `repeated_denied_tripped` when a run of identical `denied`
   * failures reaches its threshold, `trade_unclear_limit` when a trade stayed unclear past its limit (meta#606).
   * One candidate per ship, from its newest such event inside the dedupe cooldown: the scheduler suppresses a
   * repeat while the last anomaly for the key is that fresh, and once the event
   * is older than the cooldown it stops being a candidate, so one event never
   * pages twice. The window is open at its far end (+1ms) so an event and an
   * anomaly recorded at the same instant cannot both fall on the boundary.
   *
   * Requires `ANOMALY_INTERVAL_MS` to stay below the cooldown: an event is only
   * seen by ticks inside its window, and a slower loop can miss it. The 60s
   * default suits the 15 minute default cooldown; a cooldown knob set near its
   * 1 minute floor needs a faster interval.
   */
  private async checkShipEvent(
    now: Date,
    knobs: KnobValues,
    event: string,
    type: "repeated_denied" | "trade_unclear" | "construction_leftover" | "trade_loss" | "refuel_refused"
  ): Promise<AnomalyCandidate[]> {
    const since = new Date(now.getTime() - knobs["anomaly.dedupeCooldownMinutes"] * 60_000 + 1);
    const tripped = await this.events.listSince(since, 100, [event]);
    const newestPerShip = new Map<string, Record<string, unknown>>();
    for (const e of tripped) {
      const symbol = String(e.detail.shipSymbol);
      if (!newestPerShip.has(symbol)) newestPerShip.set(symbol, e.detail); // newest first
    }
    return [...newestPerShip].map(([symbol, detail]) => ({ type, dedupeKey: `${type}:${symbol}`, detail }));
  }

  private checkConsecutiveFailures(shipSymbol: string, failureCount: number, knobs: KnobValues): AnomalyCandidate | null {
    const limit = knobs["anomaly.consecutiveFailureLimit"];
    if (failureCount < limit) return null;
    return { type: "consecutive_failures", dedupeKey: `consecutive_failures:${shipSymbol}`, detail: { shipSymbol, failureCount, limit } };
  }

  private async checkErrorRate(now: Date, knobs: KnobValues): Promise<AnomalyCandidate | null> {
    const windowMinutes = knobs["anomaly.errorRateWindowMinutes"];
    const since = new Date(now.getTime() - windowMinutes * 60_000);
    const { total, errors } = await this.events.taskOutcomesBetween(since, now);
    if (total === 0) return null;
    const rate = errors / total;
    const threshold = knobs["anomaly.errorRateThreshold"];
    if (rate <= threshold) return null;
    return { type: "error_rate", dedupeKey: "error_rate", detail: { rate, threshold, windowMinutes, totalEvents: total, errorEvents: errors } };
  }

  /**
   * "Are we deciding on prices that are too old?" A market is in active use
   * when the sell leg priced it (from wherever the ship was) in the last 24h;
   * it's stale when no ship of ours has read it *in person* — the only read
   * SpaceTraders answers with trade goods — within the threshold. Freshness
   * comes from `market_intel`, the same store the planner scouts against, so
   * the alert and the planner can never disagree about what stale means.
   */
  private async checkMarketStaleness(now: Date, knobs: KnobValues): Promise<AnomalyCandidate[]> {
    const thresholdMinutes = knobs["anomaly.marketStalenessMinutes"];
    const activeSince = new Date(now.getTime() - MARKET_ACTIVE_USE_LOOKBACK_MS);
    const marketsInUse = await this.events.marketsPricedSince(activeSince);
    if (marketsInUse.length === 0) return [];

    const lastRefreshed = new Map((await this.marketIntel.getAll()).map((m) => [m.waypoint, m.lastRefreshedAt]));
    const candidates: AnomalyCandidate[] = [];
    for (const market of marketsInUse) {
      const refreshedAt = lastRefreshed.get(market);
      const staleMinutes = refreshedAt === undefined ? null : (now.getTime() - refreshedAt.getTime()) / 60_000;
      if (staleMinutes !== null && staleMinutes <= thresholdMinutes) continue;
      candidates.push({
        type: "market_stale",
        dedupeKey: `market_stale:${market}`,
        detail: { market, staleMinutes, lastRefreshedAt: refreshedAt?.toISOString() ?? null, thresholdMinutes },
      });
    }
    return candidates;
  }
}
