/**
 * Thin typed clients for the existing services (navigation/agent/fleet).
 * automation-service never calls SpaceTraders directly — every ship action and
 * every read goes through these.
 *
 * Every action that can move credits says what work it was for (meta#474, meta#476): it exists only on a client made by
 * `forWork(label)`, so one without a label does not compile.
 *
 * One credential header per call (actions add the work label), per auth-design.md decisions 5 and 22: `Authorization`
 * carries automation-service's own machine token (minted by auth-service), proving *this service* is
 * authorized to act (the same way a human operator's session would from
 * command-interface). No game credential travels: st-gateway injects the
 * agent token itself, and a machine identity queues as background there,
 * which is exactly the lane the autopilot belongs in (decision 2).
 */

import { M2MTokenError, MESSAGES, type M2MTokenSource } from "@v-m-pioneer-trading/clerk-client";
import type { TaskKind } from "./shipTaskRepo";

/**
 * One end of a nav route. SpaceTraders reports both ends with coordinates and
 * both timestamps, which is what lets us measure real flight speed instead of
 * assuming one — see observations.ts. Optional throughout because these fields
 * are only used for calibration: a response without them costs an observation,
 * never a dispatch.
 */
export interface RouteEndpoint {
  symbol: string;
  x?: number;
  y?: number;
}

export interface NavRoute {
  arrival: string;
  departureTime?: string;
  origin?: RouteEndpoint;
  destination?: RouteEndpoint;
}

export interface ShipSnapshot {
  symbol: string;
  nav: {
    systemSymbol: string;
    waypointSymbol: string;
    status: "DOCKED" | "IN_ORBIT" | "IN_TRANSIT";
    route: NavRoute;
    /** Absent in older stubs, hence optional. */
    flightMode?: string;
  };
  cooldown: { expiration: string | null };
  fuel: { current: number; capacity: number };
  cargo: { units: number; capacity: number; inventory: { symbol: string; units: number }[] };
  /** Present on a real SpaceTraders ship; absent in older stubs, hence optional. */
  engine?: { symbol?: string; speed?: number; condition?: number };
  /** Absent in older stubs, hence optional. */
  frame?: { symbol?: string; condition?: number };
  /** `condition` of the three parts is a fraction, 0 to 1, as the game sends it (meta#527). */
  reactor?: { condition?: number };
  /** Absent or null when the copy does not carry mounts: unknown, which `cannotDo` reads as capable. `[]` is a ship with none. */
  mounts?: { symbol: string }[] | null;
}

export interface SurveyData {
  signature: string;
  symbol: string;
  deposits: { symbol: string }[];
  expiration: string;
  size: string;
}

export interface WaypointSummary {
  symbol: string;
  type: string;
  x: number;
  y: number;
  traits: { symbol: string }[];
  /** The faction present there (meta#511): a ship there can be asked for a contract. Absent where there is none. */
  faction?: { symbol: string };
  /** A construction site stands here (meta#588). */
  isUnderConstruction?: boolean;
}

/**
 * What an action was for, sent as `X-Work-Kind`, `X-Work-Cycle` and `X-Work-Contract`, and its route as `X-Work-From`,
 * `X-Work-To` and `X-Work-Good` (a null one is not sent): agent-service stores it with the ledger entry, and an action
 * without it counts as made by hand. Each is 1 to 64 printable ASCII characters. `workLabel.ts` builds it.
 */
export interface WorkLabel {
  /** A task's kind, or the purchase of a ship (meta#518), which no task does. */
  kind: TaskKind | "ship";
  cycle: string;
  contract: string | null;
  from: string | null;
  to: string | null;
  good: string | null;
}

/** The headers of a label. */
const workHeaders = ({ kind, cycle, contract, from, to, good }: WorkLabel): Record<string, string> =>
  Object.fromEntries(
    Object.entries({ Kind: kind, Cycle: cycle, Contract: contract, From: from, To: to, Good: good }).flatMap(([name, value]) =>
      value === null ? [] : [[`X-Work-${name}`, value]]
    )
  );

/** One pair of markets market-service offers for a good (meta#482): it sells there for more than it costs here. */
export interface TradeOpportunity {
  good: string;
  buyWaypointSymbol: string;
  sellWaypointSymbol: string;
  purchasePrice: number;
  sellPrice: number;
  buyTradeVolume: number;
  sellTradeVolume: number;
  /** ISO times the two prices were read from the game. */
  buyReadAt: string;
  sellReadAt: string;
}

/** An entry with every field in its type: anything else in the answer is not an opportunity. */
const isOpportunity = (value: unknown): value is TradeOpportunity => {
  const o = (value ?? {}) as Record<string, unknown>;
  return (
    ["good", "buyWaypointSymbol", "sellWaypointSymbol", "buyReadAt", "sellReadAt"].every((k) => typeof o[k] === "string" && o[k] !== "") &&
    ["purchasePrice", "sellPrice", "buyTradeVolume", "sellTradeVolume"].every((k) => Number.isInteger(o[k]) && (o[k] as number) > 0)
  );
};

export interface AgentSnapshot {
  credits: number;
}

/**
 * agent-service's stored copy of the game's state (meta#297): when it was last
 * reconciled with the game, whether a reconcile is running, when agent-service
 * started, and the id of its newest recorded difference.
 */
export interface CopyStatus {
  lastReconciledAt: string | null;
  reconciling: boolean;
  startedAt: string;
  latestDifferenceId: number;
}

/** One value the game held that the copy did not, found by a reconcile. */
export interface CopyDifference {
  id: number;
  detectedAt: string;
  kind: "ship" | "contract" | "agent";
  subject: string;
  fields: string[];
}

/**
 * One system navigation-service knows (`GET /systems`). `charted` is the one field read here: true means the service
 * holds the system's full waypoint walk, so reading its waypoints is served from its cache and never walks SpaceTraders.
 */
export interface KnownSystem {
  symbol: string;
  charted: boolean;
}

export interface MarketData {
  symbol: string;
  /** When the game gave what market-service shows. An answer without prices leaves it, and them, as they were (meta#480). */
  readAt?: string;
  tradeGoods?: { symbol: string; sellPrice: number; purchasePrice: number; tradeVolume?: number }[];
  /** Listed without a ship at the market, unlike `tradeGoods` (meta#394). */
  imports?: { symbol: string }[];
  exchange?: { symbol: string }[];
  exports?: { symbol: string }[];
}

/** navigation-service's stored construction site of a waypoint (meta#520); `site` is null when nobody read it. */
export interface ConstructionSite {
  isComplete: boolean;
  readAt: string;
  materials: { tradeSymbol: string; required: number; fulfilled: number }[];
}

export interface ConstructionSiteAnswer {
  symbol: string;
  site: ConstructionSite | null;
}

/** A ship a yard offers, as the game lists it: only what a proposal reads (meta#518). */
export interface ShipyardShip {
  type: string;
  name?: string;
  purchasePrice: number;
  frame?: { fuelCapacity?: number };
  engine?: { speed?: number };
  modules?: { symbol: string; capacity?: number }[];
  mounts?: { symbol: string }[];
}

/** navigation-service's stored shipyard. `ships` only where one of ours was there when it was read. */
export interface StoredShipyard {
  ships: ShipyardShip[];
  /** `X-Read-At`; null where the answer carries none. */
  readAt: string | null;
}

export interface ContractDelivery {
  tradeSymbol: string;
  destinationSymbol: string;
  unitsRequired: number;
  unitsFulfilled: number;
}

export interface Contract {
  id: string;
  factionSymbol: string;
  type: string;
  terms: {
    deadline: string;
    payment: { onAccepted: number; onFulfilled: number };
    deliver: ContractDelivery[];
  };
  accepted: boolean;
  fulfilled: boolean;
  expiration: string;
  deadlineToAccept: string;
}

/**
 * Why an upstream call failed, in the only four flavours that lead anywhere
 * different.
 *
 * A status code is not a verdict. `502` from a hung fleet-service, `503` from
 * st-gateway holding no SpaceTraders credential, and `400` for "ship is not
 * currently docked" are three unrelated problems that the scheduler used to
 * treat identically: each one ticked `failureCount` until
 * `mine.failureRetryLimit` abandoned the target. So an expired M2M token or a
 * ten-minute fleet-service outage would quietly abandon every task in the
 * fleet and re-plan them onto targets that were never the problem — the exact
 * production failure auth-design decision 19 warns about.
 *
 * Classification happens here, once, at the only place that still holds both
 * the transport error and the response. Callers branch on the verdict, and the
 * status code is not kept at all.
 *
 * - `unavailable` — the request never reached the game. Network, timeout,
 *   5xx, or gateway backpressure. Nothing about the target is wrong.
 * - `credentials` — the fleet cannot authenticate. Our M2M token was rejected
 *   by the service we called (the family's own 401/403 sentences), or a
 *   SpaceTraders token was rejected by the game (a relayed 401), or st-gateway
 *   has no SpaceTraders credential to inject. Nothing about the target is
 *   wrong here either; the difference from `unavailable` is who has to act,
 *   not what the ship should do next.
 * - `denied` — the game itself refused us access, and the service relayed
 *   its answer unchanged: a 403 whose message is SpaceTraders' own, "Agent
 *   does not own or cannot access ship X". In practice a ship symbol that
 *   went stale at a universe reset. Nothing about the target is wrong, and
 *   re-planning onto another target changes nothing; an operator has to fix
 *   the configuration.
 * - `malformed` — this service asked for something the upstream service would
 *   not accept or could not find: a bug, a stale configuration, or a waypoint
 *   that no longer exists.
 * - `rejected` — the game understood the action and refused it in this state:
 *   cooldown, wrong nav status, not enough credits. This is the failure the
 *   retry-then-abandon policy was actually designed for.
 *
 * The split that matters to the scheduler is `rejected`/`malformed` (evidence
 * about the target, spend its retry budget) against
 * `unavailable`/`credentials`/`denied` (evidence about the fleet's plumbing
 * or configuration, don't).
 * `malformed` deliberately does *not* get a shorter fuse than `rejected`: a
 * `404` is emitted by fleet-service and agent-service for any unrouted path,
 * so a rolling deploy or a brief ingress gap produces one, and it is
 * indistinguishable from a permanently wrong request at every layer — giving
 * it zero retries would abandon the whole fleet on a single bad tick, which is
 * the failure this taxonomy exists to prevent.
 */
export type UpstreamFailureKind = "unavailable" | "credentials" | "denied" | "malformed" | "rejected";

/** The verdicts that say nothing about the target, and so spend the unrelated budget. */
export const UNRELATED_FAILURE_KINDS: ReadonlySet<UpstreamFailureKind> = new Set(["unavailable", "credentials", "denied"]);

/**
 * The gateway answers `503` both for "auth-service has no agent token yet" and
 * for "auth-service is down", and only says which in the message (st-gateway
 * README, "Errors the gateway generates itself"). The first is a credential
 * problem an operator must fix; the second resolves on its own. There is no
 * machine-readable discriminator to read instead, so this matches the word the
 * gateway puts in exactly one of the two sentences.
 *
 * Two known gaps, both of which read `unavailable` instead — the same
 * behaviour, a less precise label. navigation-service collapses every upstream
 * 5xx into its own `502`, so a missing credential reached through a market or
 * waypoint lookup arrives with the wrong status and no matching message; and
 * st-gateway reports a *wrong shared secret* (auth-service `403`) with the
 * "auth-service unavailable" sentence, though it needs an operator too.
 */
const CREDENTIAL_UNCONFIGURED = /credential not configured/i;

/**
 * The one sentence an introspecting service answers a `403` with: *our*
 * machine token is genuine but lacks the route's scope (decision 21;
 * `@v-m-pioneer-trading/clerk-client` pins it byte for byte, and
 * meta `token-introspection.md` lists it as the family's only `403`). The
 * family's other two sentences, `a bearer token is required` and `invalid or
 * expired session`, are `401`s, and a `401` is `credentials` whatever it
 * says, so they are not consulted here.
 *
 * A `403` without this sentence was not written by the family at all: the
 * three services relay SpaceTraders' status and message unchanged (meta
 * `docs/design/upstream-errors.md`), so it is the game refusing us access to
 * what we named. A ship symbol left stale by a universe reset produced `403
 * Agent does not own or cannot access ship RADOMSKY-TEST-1.` in production,
 * and it was logged as `credentials` for as long as it lasted, sending an
 * operator to auth-service for a config problem.
 */
const isFamilyScopeRefusal = (body: string): boolean => body.includes(MESSAGES.missingScope);

/** What a trade's caller saw before it: the price per unit, and whether another batch follows (meta#606). */
export interface TradeQuote {
  price: number | null;
  more: boolean;
}

/**
 * Decides the verdict from what an upstream answer actually carries.
 *
 * `400` defaults to `rejected` because that is what SpaceTraders returns for
 * nearly every gameplay refusal, and the three services pass the game's status
 * and message straight through. Our own bad request looks different *when
 * fleet-service is the one answering*: its tsoa validation failures add
 * `error.fields` (fleet-service README, "Errors"). It is the only one of the
 * three that does — agent-service answers plain text and navigation-service
 * answers RFC 9457 problem+json — so their own validation failures read as
 * `rejected`. That errs toward giving the target its full retry budget, which
 * is the safe direction, and is why the `fields` check is a bonus signal
 * rather than the rule.
 *
 * `404` is `malformed` rather than `rejected`: every ship and waypoint we name
 * comes from configuration or our own database. It is *not* proof of a
 * permanent bug — both services 404 any unrouted path, so a deploy produces
 * one — which is why `malformed` keeps the normal retry budget.
 */
export function classifyUpstreamStatus(status: number, body = ""): UpstreamFailureKind {
  // A 401 is a rejected credential whoever presented it: ours, refused by the
  // service we called, or the gateway's injected agent token, refused by the
  // game (`game-token-rejected` in meta's gateway fixtures). Either way an
  // operator looks at auth-service. A 403 is `credentials` only when the
  // family wrote it — the scope sentence — because the game's own 403 says
  // the credential was fine and the *ship* is not ours.
  // The scope 403 stays `credentials` deliberately: our machine token is
  // genuine but lacks a scope, and only auth-service's grant can change that.
  if (status === 401) return "credentials";
  if (status === 403) return isFamilyScopeRefusal(body) ? "credentials" : "denied";
  if (status === 503 && CREDENTIAL_UNCONFIGURED.test(body)) return "credentials";
  // 429 is the gateway's token bucket telling us to come back, not a refusal;
  // 408 and 425 are a proxy talking about the connection, not about the game.
  //
  // A 5xx that is not the credential sentence above lands here, and that
  // includes every upstream's introspection 503, "the authentication service
  // could not process this request" (decision 21, meta#80): auth-service is
  // down or restarting, which fixes itself and must never spend a target's
  // retry budget. It carries no numeric code by design, so there is nothing
  // to match beyond the status; do not add a check that could route it to
  // `credentials`.
  if (status === 408 || status === 425 || status === 429 || status >= 500) return "unavailable";
  if (status === 400) return hasValidationFields(body) ? "malformed" : "rejected";
  if (status === 409 || status === 422) return "rejected";
  if (status >= 400) return "malformed";
  return "unavailable";
}

function hasValidationFields(body: string): boolean {
  try {
    const parsed = JSON.parse(body) as { error?: { fields?: unknown } } | null;
    return parsed?.error?.fields !== undefined;
  } catch {
    return false; // not our envelope at all; fall back to the status
  }
}

export class UpstreamCallError extends Error {
  /** The ship the failing call asked about, when it asked about one (set by `getShip`). */
  requestedShip?: string;

  /**
   * The HTTP status of an answer that came back, absent when none did. Branch on
   * `kind`, not on this: the readers are the copy checks (copyReconcile.ts, copyDifferences.ts) and `getShips`, which turns a 503 into `CopyNotFilledError`,
   * which must tell "agent-service has no /copy routes" (404) from a failure.
   */
  status?: number;

  /** No request was made at all (no machine token), so the game carried nothing out (meta#606). */
  notSent?: boolean;

  /**
   * `message` is the whole story — the internal URL and the upstream's body —
   * and goes to the container log only. `requestLine` is what may be shown to
   * anyone (#45): method, path, and the status with SpaceTraders' numeric
   * `error.code` or "no response", built from values this service chose or
   * parsed as numbers, never from upstream text. It is a rendered string, not a
   * status field, on purpose: branch on `kind`, never on a status.
   */
  constructor(
    message: string,
    public kind: UpstreamFailureKind,
    public requestLine?: string,
    options?: { cause?: unknown; status?: number }
  ) {
    super(message, options);
    this.status = options?.status;
  }
}

/**
 * agent-service's stored copy answered 503: it has not been filled once yet. Decided here, where the
 * answer is still in hand (like the verdict), so a caller asks `instanceof`, never a status.
 */
export class CopyNotFilledError extends UpstreamCallError {}

/** `GET /ships/X`: the path only, never the internal origin it was sent to. */
function requestOf(method: string, url: string): string {
  let path = "/";
  try {
    path = new URL(url).pathname;
  } catch {
    // every URL here is built from configured service URLs; keep the "/" fallback
  }
  return `${method} ${path}`;
}

/** SpaceTraders' numeric `error.code` from an `{ error: { code } }` body, else nothing. Never any text. */
function gameCodeOf(body: string): number | undefined {
  try {
    const code = (JSON.parse(body) as { error?: { code?: unknown } } | null)?.error?.code;
    return Number.isInteger(code) ? (code as number) : undefined;
  } catch {
    return undefined;
  }
}

const CALL_TIMEOUT_MS = 15_000;

/** `profit_drop`'s read is asked from the anomaly tick, which every other alarm waits on. */
const EARNINGS_TIMEOUT_MS = 5_000;
/** A cycle report holds up the walk, and a lost one only undercounts. */
const CYCLE_REPORT_TIMEOUT_MS = 2000;

/** A stored read is a local lookup asked from inside the tick, the fleet walk and public reads, so it gives up fast. */
const STORED_READ_TIMEOUT_MS = 2_000;

/**
 * A hand-pressed accept waits longer than agent-service does (30 s, meta#193): at the default 15 s a timeout here would
 * report an unknown outcome for a call agent-service is still waiting on.
 */
export const HAND_ACCEPT_TIMEOUT_MS = 35_000;

/** As for the hand accept, and for the same reason: agent-service waits up to 30 s on the gateway (meta#518). */
export const PURCHASE_TIMEOUT_MS = 35_000;

/**
 * A full reconcile walks every ship and contract at the gateway's rate (about 9 s for 60 ships,
 * about 30 s for 1,100 contracts), so it gets its own deadline. On the shared one a reconcile
 * still running would be reported as a failure.
 */
export const RECONCILE_TIMEOUT_MS = 120_000;

export function createGameClients(config: {
  navigationServiceUrl: string;
  /** Every market read and refresh (meta#480). */
  marketServiceUrl: string;
  agentServiceUrl: string;
  fleetServiceUrl: string;
  authTokenSource: M2MTokenSource;
}) {
  async function request<T>(url: string, init: Omit<RequestInit, "headers"> & { headers?: Record<string, string> }, timeoutMs: number): Promise<T> {
    let m2mToken: string;
    try {
      m2mToken = await config.authTokenSource.getToken();
    } catch (err) {
      // No request was made, so this is never `internal`: the center refusing
      // our caller secret needs an operator (`credentials`), and anything
      // else is the center being slow, down or odd (`unavailable`). Only the
      // error's kind goes into the message, never its text.
      const kind: UpstreamFailureKind =
        err instanceof M2MTokenError && err.kind === "unknown-caller" ? "credentials" : "unavailable";
      const unsent = new UpstreamCallError(
        `${init.method ?? "GET"} ${url}: machine token unavailable: ${err instanceof M2MTokenError ? err.kind : "unexpected error"}`,
        kind,
        `${requestOf(init.method ?? "GET", url)}: machine token unavailable`
      );
      unsent.notSent = true;
      throw unsent;
    }
    let res: Response;
    try {
      res = await fetch(url, {
        ...init,
        headers: {
          Authorization: `Bearer ${m2mToken}`,
          ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...init.headers,
        },
        // A hung navigation/agent/fleet-service call would otherwise block the
        // scheduler's re-entrancy guard forever, silently freezing all mining
        // progress with no recovery short of a restart.
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new UpstreamCallError(`${init.method ?? "GET"} ${url}: ${String(err)}`, "unavailable", `${requestOf(init.method ?? "GET", url)}: no response`, {
        cause: err,
      });
    }
    const text = await res.text();
    if (!res.ok) {
      const gameCode = gameCodeOf(text);
      throw new UpstreamCallError(
        `${init.method ?? "GET"} ${url}: ${String(res.status)} ${text}`,
        classifyUpstreamStatus(res.status, text),
        `${requestOf(init.method ?? "GET", url)}: ${String(res.status)}${gameCode === undefined ? "" : ` (code ${String(gameCode)})`}`,
        { status: res.status }
      );
    }
    return text.length > 0 ? (JSON.parse(text) as T) : (undefined as T);
  }

  /** The only reads; they take no label and send nothing. */
  const callJson = <T>(url: string, timeoutMs = CALL_TIMEOUT_MS) => request<T>(url, {}, timeoutMs);

  /** Every request that is not a GET. `label` is null for the reconcile and the site's refresh, which move nothing. */
  const send = <T>(label: WorkLabel | null, url: string, body?: unknown, timeoutMs = CALL_TIMEOUT_MS) =>
    request<T>(
      url,
      {
        method: "POST",
        body: body !== undefined ? JSON.stringify(body) : undefined,
        headers: label === null ? {} : workHeaders(label),
      },
      timeoutMs
    );

  // The copy's own 503 (not filled once yet) is decided here, where the answer is still in hand: a caller asks `instanceof`.
  const copyRead = <T>(read: Promise<T>): Promise<T> =>
    read.catch((err: unknown) => {
      if (err instanceof UpstreamCallError && err.status === 503) {
        throw new CopyNotFilledError(err.message, err.kind, err.requestLine, { cause: err, status: err.status });
      }
      throw err;
    });

  /** A GET without `Authorization`: what it says on a failure is `unread`, never the service's text. */
  const bare = async <T>(url: string, unread: string, of: (res: Response) => Promise<T>): Promise<T> => {
    try {
      return await of(await fetch(url, { signal: AbortSignal.timeout(STORED_READ_TIMEOUT_MS) }));
    } catch (err) {
      throw new UpstreamCallError(`GET ${url}: ${String(err)}`, "unavailable", `${requestOf("GET", url)}: ${unread}`, { cause: err });
    }
  };
  const bodyOf = async (res: Response): Promise<unknown> => {
    if (!res.ok) throw new Error(`answered ${String(res.status)}`);
    return JSON.parse(await res.text()) as unknown;
  };

  /** A read without `Authorization`, so the service answers from its store or with a 401 (null). */
  const storedRead = <T>(url: string, unread: string): Promise<T | null> =>
    bare(url, unread, async (res) => (res.status === 401 ? null : ((await bodyOf(res)) as T)));

  const reads = {
    getShip: async (shipSymbol: string, timeoutMs?: number) => {
      try {
        return await copyRead(callJson<ShipSnapshot>(`${config.agentServiceUrl}/copy/ships/${shipSymbol}`, timeoutMs));
      } catch (err) {
        // So an event can name the ship that was actually asked about, not
        // whichever ship the scheduler is configured for.
        if (err instanceof UpstreamCallError) err.requestedShip = shipSymbol;
        throw err;
      }
    },

    // The reads come from agent-service's stored copy, never from the game
    // (meta#297): a read spends no game request. A 503 while no copy exists yet
    // is `unavailable`, which spends no retry budget.
    getAgent: () => copyRead(callJson<AgentSnapshot>(`${config.agentServiceUrl}/copy/agent`)),

    getContracts: () => copyRead(callJson<Contract[]>(`${config.agentServiceUrl}/copy/contracts`)),

    /** Every ship of the stored copy, in one read (meta#192): what an evaluation reads instead of one `getShip` per ship. */
    getShips: (timeoutMs?: number) => copyRead(callJson<ShipSnapshot[]>(`${config.agentServiceUrl}/copy/ships`, timeoutMs)),

    /** Every system navigation-service knows, answered from its store alone: it never calls SpaceTraders. */
    getKnownSystems: () => callJson<{ data: KnownSystem[] }>(`${config.navigationServiceUrl}/systems`).then((r) => r.data),

    getCopyStatus: () => copyRead(callJson<CopyStatus>(`${config.agentServiceUrl}/copy`)),

    getCopyDifferences: (after: number) =>
      callJson<CopyDifference[]>(`${config.agentServiceUrl}/copy/differences?after=${String(after)}`),

    getSystemWaypoints: (systemSymbol: string) =>
      callJson<{ data: WaypointSummary[] }>(
        `${config.navigationServiceUrl}/systems/${systemSymbol}/waypoints`
      ).then((r) => r.data),

    /** A signed-in read past market-service's 60 s: always one game call (meta#460). */
    getFreshMarket: (waypointSymbol: string) =>
      callJson<MarketData>(`${config.marketServiceUrl}/waypoints/${waypointSymbol}/market?forceRefresh=true`),

    /**
     * market-service's stored market, at any age (meta#394). Sent without `Authorization`, which is what keeps it from
     * ever calling SpaceTraders for it; a method of its own, so no argument can turn it into the signed-in read. Null
     * when nothing is stored (401); every other failure is `unavailable`.
     */
    getStoredMarket: (waypointSymbol: string): Promise<MarketData | null> =>
      storedRead<MarketData>(`${config.marketServiceUrl}/waypoints/${waypointSymbol}/market`, "stored market unread"),

    /**
     * Every stored market of a system, in one read and without `Authorization` (meta#480). It is public, so a 401 is a
     * failure like any other: an empty list alone says nothing is stored.
     */
    getStoredMarkets: (systemSymbol: string): Promise<MarketData[]> =>
      bare(`${config.marketServiceUrl}/systems/${systemSymbol}/markets`, "stored markets unread", async (res) => {
        const { markets } = (await bodyOf(res)) as { markets?: unknown };
        if (!Array.isArray(markets)) throw new Error("answered no list");
        return markets as MarketData[];
      }),

    /**
     * The trade opportunities of a system (meta#482), stored only and public: sent without `Authorization`, no game call.
     * Entries that are not opportunities are left out.
     */
    getOpportunities: (systemSymbol: string): Promise<TradeOpportunity[]> =>
      bare(`${config.marketServiceUrl}/systems/${systemSymbol}/opportunities?limit=1000`, "opportunities unread", async (res) => {
        const { opportunities } = (await bodyOf(res)) as { opportunities?: unknown };
        if (!Array.isArray(opportunities)) throw new Error("answered no list");
        return opportunities.filter(isOpportunity);
      }),

    /** The stored waypoints of a system, on the same terms (meta#511): null when it is not stored (401). */
    getStoredWaypoints: (systemSymbol: string): Promise<WaypointSummary[] | null> =>
      storedRead<{ data: WaypointSummary[] }>(`${config.navigationServiceUrl}/systems/${systemSymbol}/waypoints`, "stored waypoints unread").then(
        (answer) => answer?.data ?? null
      ),

    /** A signed-in read past the store (meta#518): always one game call, with prices only while a ship of ours is there. */
    getFreshShipyard: (waypointSymbol: string) =>
      callJson<{ ships?: ShipyardShip[] }>(`${config.navigationServiceUrl}/waypoints/${waypointSymbol}/shipyard?forceRefresh=true`),

    /** The stored shipyard of a waypoint (meta#518), on the same terms: null when it is not stored (401). */
    getStoredShipyard: (waypointSymbol: string): Promise<StoredShipyard | null> =>
      bare(`${config.navigationServiceUrl}/waypoints/${waypointSymbol}/shipyard`, "stored shipyard unread", async (res) => {
        if (res.status === 401) return null;
        const { ships } = (await bodyOf(res)) as { ships?: unknown };
        const readAt = Date.parse(res.headers.get("x-read-at") ?? "");
        return { ships: Array.isArray(ships) ? (ships as ShipyardShip[]) : [], readAt: Number.isNaN(readAt) ? null : new Date(readAt).toISOString() };
      }),

    /** The stored construction site (meta#588): public at navigation-service, from its store alone for every caller. */
    getStoredConstruction: async (waypointSymbol: string): Promise<ConstructionSiteAnswer> =>
      (await storedRead<ConstructionSiteAnswer>(`${config.navigationServiceUrl}/waypoints/${waypointSymbol}/construction`, "stored site unread")) ?? {
        symbol: waypointSymbol,
        site: null,
      },

  };

  // Purchases and sells move credits, so they're owned by agent-service (which
  // records them into its transaction history) rather than fleet-service.
  const actions = (label: WorkLabel) => {
    const fleetAction = <T>(shipSymbol: string, action: string, body?: unknown) =>
      send<T>(label, `${config.fleetServiceUrl}/ships/${shipSymbol}/${action}`, body);
    const agentShipAction = <T>(shipSymbol: string, action: string, body?: unknown) =>
      send<T>(label, `${config.agentServiceUrl}/ships/${shipSymbol}/${action}`, body);

    return {
      /** `timeoutMs` only for the operator's press (HAND_ACCEPT_TIMEOUT_MS); discovery keeps the default. */
      acceptContract: (contractId: string, timeoutMs?: number) =>
        send<{ agent: AgentSnapshot; contract: Contract }>(label, `${config.agentServiceUrl}/contracts/${contractId}/accept`, undefined, timeoutMs),

      /** Asks the faction where the ship is for a contract (meta#511). The default timeout; fleet-service stores the answer. */
      negotiateContract: (shipSymbol: string) => fleetAction<{ data: { contract: Contract } }>(shipSymbol, "negotiate/contract"),

      /** Buys a ship at a yard where one of ours is (meta#518): the one call, made once. The answer is read unchecked. */
      purchaseShip: (shipType: string, waypointSymbol: string) =>
        send<{ ship?: { symbol?: unknown }; transaction?: { price?: unknown } } | undefined>(
          label,
          `${config.agentServiceUrl}/ships/purchase`,
          { shipType, waypointSymbol },
          PURCHASE_TIMEOUT_MS
        ),

      fulfillContract: (contractId: string) =>
        send<{ agent: AgentSnapshot; contract: Contract }>(label, `${config.agentServiceUrl}/contracts/${contractId}/fulfill`),

      /** The finish of a cycle that began at `startedAt` (meta#492): no game call. One try. */
      finishCycle: (startedAt: Date) =>
        send<undefined>(label, `${config.agentServiceUrl}/earnings/cycles`, { startedAt }, CYCLE_REPORT_TIMEOUT_MS),

      orbit: (shipSymbol: string) => fleetAction(shipSymbol, "orbit"),
      dock: (shipSymbol: string) => fleetAction(shipSymbol, "dock"),

      navigate: (shipSymbol: string, waypointSymbol: string) =>
        fleetAction<{ data: { nav: ShipSnapshot["nav"] & { flightMode?: string }; fuel?: { consumed?: { amount?: number } } } }>(shipSymbol, "navigate", { waypointSymbol }),

      survey: (shipSymbol: string) =>
        fleetAction<{ data: { surveys: SurveyData[]; cooldown: { expiration: string } } }>(
          shipSymbol,
          "survey"
        ),

      extractWithSurvey: (shipSymbol: string, survey: SurveyData) =>
        fleetAction<{
          data: { extraction: { yield: { symbol: string; units: number } }; cooldown: { expiration: string } };
        }>(shipSymbol, "extract/survey", survey),

      /** Takes gas at a gas giant (meta#515): no survey. */
      siphon: (shipSymbol: string) =>
        fleetAction<{ data: { siphon: { yield: { symbol: string; units: number } }; cooldown: { expiration: string } } }>(shipSymbol, "siphon"),

      // `quote` is for the trade's note (tradeGate.ts, meta#606); the request does not carry it.
      sell: (shipSymbol: string, tradeSymbol: string, units: number, _quote?: TradeQuote) =>
        agentShipAction<{ data: { transaction: { totalPrice: number } } }>(shipSymbol, "sell", {
          symbol: tradeSymbol,
          units,
        }),

      // The transaction is optional in the type because it's only used to
      // calibrate fuel cost (observations.ts) — a refuel that reports no price
      // still refuels the ship, it just teaches us nothing.
      refuel: (shipSymbol: string) =>
        fleetAction<{ data?: { transaction?: { units?: number; totalPrice?: number } } } | undefined>(shipSymbol, "refuel"),

      purchase: (shipSymbol: string, tradeSymbol: string, units: number, _quote?: TradeQuote) =>
        agentShipAction<{ data: { transaction: { totalPrice: number } } }>(shipSymbol, "purchase", {
          symbol: tradeSymbol,
          units,
        }),

      /** Gives a material aboard to a construction site (meta#589): one game call. Not a purchase. */
      supplyConstruction: (shipSymbol: string, waypointSymbol: string, tradeSymbol: string, units: number) =>
        fleetAction<{ data: { construction: { isComplete: boolean; materials: ConstructionSite["materials"] } } }>(shipSymbol, "construction/supply", {
          waypointSymbol,
          tradeSymbol,
          units,
        }),

      deliverContract: (
        contractId: string,
        shipSymbol: string,
        tradeSymbol: string,
        units: number
      ) =>
        send<{ data: { contract: Contract } }>(label, `${config.fleetServiceUrl}/contracts/${contractId}/deliver`, {
          shipSymbol,
          tradeSymbol,
          units,
        }),
    };
  };

  return {
    ...reads,

    /** agent-service's ledger, hour by hour. Unchecked on purpose: `profit_drop` checks what it judges (anomaly.ts). */
    getEarnings: () => callJson<unknown>(`${config.agentServiceUrl}/earnings?hours=6`, EARNINGS_TIMEOUT_MS),

    /** The one call that makes agent-service read the game in full. Only copyReconcile.ts sends it. */
    reconcileCopy: () =>
      send<{ lastReconciledAt: string }>(null, `${config.agentServiceUrl}/copy/reconcile`, undefined, RECONCILE_TIMEOUT_MS),

    /** One game call: navigation-service reads the site again (meta#588). Takes `fleet:control` (ours) or `universe:refresh`. Only constructionKeeper.ts sends it. */
    refreshConstructionSite: (waypointSymbol: string) =>
      send<ConstructionSiteAnswer>(null, `${config.navigationServiceUrl}/waypoints/${waypointSymbol}/construction/refresh`),

    /** The reads and every ship and contract action, each sent with `label`. */
    forWork: (label: WorkLabel) => ({ ...reads, ...actions(label) }),
  };
}

/** What the service holds: the reads and the reconcile. It can send no action. */
export type UnlabelledClients = ReturnType<typeof createGameClients>;

/** The reads every client has, labelled or not. */
export type GameReads = Omit<UnlabelledClients, "getEarnings" | "reconcileCopy" | "refreshConstructionSite" | "forWork">;

/** A labelled client: what the FSMs and the accept calls use. */
export type GameClients = ReturnType<UnlabelledClients["forWork"]>;
