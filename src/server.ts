import cors from "cors";
import express from "express";
import {
  type M2MTokenSource,
  createExpressAuth,
  notFound,
  passthrough,
  secured,
  type ExpressAuth,
} from "@v-m-pioneer-trading/clerk-client";
import { ValidateError } from "@tsoa/runtime";
import type { Server } from "http";
import type { Pool } from "pg";
import { AnomalyChecker, AnomalyRepo } from "./anomaly";
import { AnomalyAcknowledgements } from "./anomalyAcknowledgement";
import type { AnomalyConfig } from "./anomalyScheduler";
import { AnomalyScheduler } from "./anomalyScheduler";
import { CopyDifferenceCursor, CopyDifferenceSource } from "./copyDifferences";
import { CopyReconciler } from "./copyReconcile";
import { declaring, HELD_BODY_ERROR, routePolicy, type Registrar } from "./auth";
import { AutopilotLifecycle, LifecycleClosedError } from "./autopilotLifecycle";
import { createPress } from "./press";
import { confirmedCycleOf } from "./pauseState";
import { ConfirmedCycles, purchaseWasSent, readStamps } from "./confirmedCycles";
import { AutopilotState } from "./autopilotState";
import type { Clock } from "./clock";
import { systemClock } from "./clock";
import type { ServiceConfig } from "./config";
import { configFromEnv, fetchStartupToken, resolveM2MTokenSource } from "./config";
import { ConstructionRepo, type ConstructionDeps } from "./construction";
import { ConstructionKeeper } from "./constructionKeeper";
import { CONSTRUCTION_LOCAL } from "./controllers/construction.controller";
import { ContractRepo } from "./contractRepo";
import { AUTOPILOT_LOCAL, type AutopilotDeps, EVENTS_LOCAL, HttpError, OBSERVABILITY_LOCAL, PLANNER_LOCAL, READ_QUEUES_LOCAL } from "./controllers/support";
import { createPool, migrate } from "./db";
import { EventLog } from "./eventLog";
import { acceptByHand, listContractDecisions } from "./contractDecisions";
import { NextContractKeeper } from "./nextContract";
import { evaluateShips, waitingAtSite } from "./evaluation";
import { ShipOrderKeeper } from "./shipOrder";
import { UpstreamCallError } from "./gameClients";
import { logFailure } from "./failureDetail";
import { createGameClients } from "./gameClients";
import { LegacyErrorTextScrubber } from "./legacyScrub";
import { KnobRepo } from "./knobs";
import { MarketIntelRepo } from "./marketIntelRepo";
import { RetentionScheduler } from "./retentionScheduler";
import { UniverseResetWatcher } from "./universeReset";
import { ObservationRepo } from "./observations";
import { Planner } from "./planner";
import { RegisterRoutes } from "./generated/routes";
import { BUSY_RETRY_AFTER_SECONDS, CallerGone, ReadQueueFull, readQueues } from "./readQueue";
import { FleetScheduler } from "./scheduler";
import type { ShipTask } from "./shipTaskRepo";
import { ShipTaskRepo } from "./shipTaskRepo";
import { installShutdownHandlers, shutdownGracefully, type ShutdownSteps } from "./shutdown";
import { WebhookDelivery } from "./webhookDelivery";

/**
 * How long a SIGTERM may take before the process gives up and exits 1.
 * Production is Docker on EC2: `docker stop` sends SIGTERM and SIGKILLs after
 * 10 s by default (the deploy passes `-t 9`), so this stays under both and
 * the service exits on its own terms. It does not outlast every tick — the
 * 15 s upstream timeout is per call, and a tick makes several — so a tick
 * caught mid-call is cut off; the lifecycle row is safe regardless, because
 * closing the lifecycle is the first step and finishes in milliseconds.
 */
const SHUTDOWN_TIMEOUT_MS = 8_000;

/** What the entrypoint needs from an app beyond the Express handler itself. */
interface AppLifecycleHandles {
  /** Settles once the persisted autopilot state is restored; rejects if it could not be. */
  autopilotRestored: Promise<void>;
  /** Shutdown steps 1 and 2: refuse lifecycle changes, then drain and stop every scheduler. */
  closeLifecycle: () => Promise<void>;
  stopSchedulers: () => Promise<void>;
  /** Starts the #45 background scrub of old rows. The entrypoint calls it once listening; tests drive `LegacyErrorTextScrubber` directly. */
  startLegacyScrub: () => void;
}
// Keyed by the app rather than hung on app.locals, which is untyped and is
// where the test-only hooks live; these are for the entrypoint.
const appHandles = new WeakMap<object, AppLifecycleHandles>();
const handlesOf = (app: object): AppLifecycleHandles => {
  const handles = appHandles.get(app);
  if (handles === undefined) throw new TypeError("not an app built by createApp");
  return handles;
};

/** Resolves once `app` has restored the persisted autopilot state (Q29). */
export const autopilotRestored = (app: object): Promise<void> => handlesOf(app).autopilotRestored;
/** Refuses further arm/pause/abort and waits until every accepted one is persisted. */
export const closeLifecycle = (app: object): Promise<void> => handlesOf(app).closeLifecycle();
/** Stops the fleet and anomaly loops, each awaiting its in-flight tick. Not an abort: nothing is persisted. */
export const stopSchedulers = (app: object): Promise<void> => handlesOf(app).stopSchedulers();
/** Starts the background scrub of pre-#45 error text (legacyScrub.ts). Returns at once; the scrub logs its own start and end. */
export const startLegacyScrub = (app: object): void => {
  handlesOf(app).startLegacyScrub();
};

/** Listens as the process does. */
export const serve = (app: express.Express, port: number, onListening?: () => void): Server => {
  const server = app.listen(port, onListening);
  // Every header of a request is read, whatever their number (the size cap stays): one of them decides where a read waits.
  server.maxHeadersCount = 0;
  return server;
};

/** The entrypoint's shutdown, step by step (see `ShutdownSteps` for why this order). Exported so a test runs the same wiring. */
export const shutdownStepsFor = (app: object, server: Server, pool: Pool): ShutdownSteps => ({
  closeLifecycle: () => closeLifecycle(app),
  stopSchedulers: () => stopSchedulers(app),
  closeServer: () =>
    new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    }),
  closePool: () => pool.end(),
});

/**
 * Safety net for a direct `createApp` caller that wires up `mining` without
 * also supplying `authTokenSource` — the real entrypoint and `createTestApp`
 * both always supply one explicitly, so this only ever fires as a fallback.
 * It hands out a string no center recognises, so gameClients' calls would
 * still 401 against a real agent/fleet-service: this fails safe rather than open.
 */
const fallbackAuthTokenSource = (): M2MTokenSource => ({
  getToken: () => Promise.resolve("unconfigured-machine-token"),
});

export interface MiningConfig {
  navigationServiceUrl: string;
  marketServiceUrl: string;
  agentServiceUrl: string;
  fleetServiceUrl: string;
  schedulerIntervalMs: number;
  replanIntervalMs: number;
}

export interface RetentionConfig {
  intervalMs: number;
}

export interface AppOptions {
  pool: Pool;
  /**
   * Required: a caller cannot construct this service without deciding what it
   * trusts. Production passes `createExpressAuth(loadIntrospectionConfig())`,
   * which asks auth-service about every credential (decision 21); tests pass
   * one wired to a stub center via `createTestApp`.
   */
  auth: ExpressAuth;
  clock?: Clock;
  /** Optional so lifecycle-only deployments and tests get arm/pause/abort with no ship-driving scheduler at all. */
  mining?: MiningConfig;
  /** Optional for the same reason; tests drive `RetentionScheduler` directly (retention.test.ts). */
  retention?: RetentionConfig;
  /** Optional: needs a webhook URL, so a deployment without one doesn't run checks that can't deliver anywhere. */
  anomaly?: AnomalyConfig;
  /**
   * Starts the reconcile clock (copyReconcile.ts). Only the real server asks: a test app that
   * builds game clients would otherwise leave a live loop behind it. `forceTick` works without it.
   */
  copyReconcile?: boolean;
  /**
   * Starts the universe-reset watcher (universeReset.ts, meta#352) against auth-service's status URL.
   * Only the real server asks, like `copyReconcile`: it polls once at start and every minute after.
   */
  universeReset?: { statusUrl: string };
  /** Starts the construction keeper's clock (constructionKeeper.ts), which may spend game calls. Only the real server asks. */
  constructionKeeper?: boolean;
  corsAllowedOrigin?: string;
  /**
   * What gameClients presents as `Authorization` on every outbound call to
   * agent/fleet-service (auth-design.md decision 22). Only meaningful
   * alongside `mining`. Optional so a caller that wires no `mining` needn't
   * think about it; with `mining` set but this absent it falls back to a
   * token no center recognises, which fails safe rather than open. The entrypoint and `createTestApp` both supply one.
   */
  authTokenSource?: M2MTokenSource;
}

export function createApp(options: AppOptions) {
  const {
    pool,
    auth,
    clock = systemClock,
    mining,
    retention,
    anomaly,
    copyReconcile = false,
    universeReset,
    constructionKeeper = false,
    corsAllowedOrigin = "http://localhost:3000",
    authTokenSource,
  } = options;

  // secured(): a route registered on the app below without a
  // declaration as its first handler refuses to start. "Public" is something a
  // route says out loud, never something that happens because a lookup missed.
  const app = secured(express());
  // Every response here is either a live status check or reflects mutable
  // autopilot/event state — none of it is meaningfully cacheable
  app.set("etag", false);
  // cors() first: it terminates a preflight itself, which is what lets a
  // browser's OPTIONS through. Mounted after the guard, the router would answer
  // the preflight with no Access-Control-Allow-Origin and the browser fails it.
  app.use(
    passthrough(
      cors({
        origin: corsAllowedOrigin,
        methods: ["GET", "POST", "PUT", "OPTIONS"],
        allowedHeaders: ["Content-Type", "Authorization"],
      }),
      "answers CORS preflights; never serves a resource"
    )
  );
  // A body the parser refuses is held, not raised: the route's own guard runs first (a caller with no session is a
  // 401, never a 400 or 413 about a body nobody authorized), and the guard's next handler (auth.ts `declaring`)
  // raises the held error for a caller who passed it.
  const parseJson = express.json();
  app.use(
    passthrough(
      (req: express.Request, res: express.Response, next: express.NextFunction) => { parseJson(req, res, (err?: unknown) => {
          if (err !== undefined) res.locals[HELD_BODY_ERROR] = err;
          next();
        }); },
      "parses bodies; never answers a request for a resource (a refusal is held for the route's guard)"
    )
  );

  const state = new AutopilotState();
  const events = new EventLog(pool, clock);
  const tasks = new ShipTaskRepo(pool, clock);
  const knobs = new KnobRepo(pool);
  const anomalyRepo = new AnomalyRepo(pool, clock);
  const acknowledgements = new AnomalyAcknowledgements(pool, clock);
  const contracts = new ContractRepo(pool, clock);
  const observations = new ObservationRepo(pool, clock);
  const marketIntel = new MarketIntelRepo(pool, clock);

  const gameClients =
    mining !== undefined
      ? createGameClients({ ...mining, authTokenSource: authTokenSource ?? fallbackAuthTokenSource() })
      : null;
  const planner = gameClients !== null ? new Planner(gameClients, knobs, observations, contracts, marketIntel, tasks) : null;
  // meta#484: which confirmed cycles run is this process's memory only.
  const confirmed = new ConfirmedCycles();
  app.locals.confirmedCycles = confirmed;
  // meta#511: one for the tick, the decisions read and the press, so they judge by one rule and settle together.
  const nextContract =
    gameClients !== null && planner !== null
      ? new NextContractKeeper({ pool, clock, clients: gameClients, knobs, state, tasks, events, planner, confirmed })
      : null;
  // meta#518: one for the tick, the read and the press, so they judge by one rule.
  const shipOrder =
    gameClients !== null && planner !== null
      ? new ShipOrderKeeper({
          pool,
          clock,
          clients: gameClients,
          state,
          confirmed,
          tasks,
          contracts,
          planner,
          nextReset: () => universeResetWatcher?.nextReset() ?? null,
        })
      : null;
  const scheduler =
    mining !== undefined && gameClients !== null && planner !== null
      ? new FleetScheduler({
          state,
          tasks,
          events,
          clients: gameClients,
          clock,
          planner,
          knobs,
          contracts,
          marketIntel,
          observations,
          pool,
          confirmed,
          nextContract: nextContract ?? undefined,
          shipOrder: shipOrder ?? undefined,
          intervalMs: mining.schedulerIntervalMs,
          replanIntervalMs: mining.replanIntervalMs,
        })
      : null;

  // Anomaly detection runs independent of autopilot arm/pause/abort:
  // an idle or erroring fleet is exactly what an operator needs to hear about
  // whether or not autopilot happens to be armed right now.
  // Retention (meta#42) is housekeeping on the same footing: independent of
  // arm/pause/abort and of shadow, and on its own loop so a failed prune never
  // reaches a fleet or anomaly tick.
  const retentionScheduler =
    retention !== undefined
      ? new RetentionScheduler({ events, observations, acknowledgements, clock, intervalMs: retention.intervalMs })
      : null;
  retentionScheduler?.start();

  // The stored copy's reconcile clock (meta#297), on the same footing: needs
  // only the game clients, not an armed autopilot.
  const copyReconciler = gameClients !== null ? new CopyReconciler({ clients: gameClients, knobs, events, clock }) : null;
  if (copyReconcile) copyReconciler?.start();

  // A construction site as a project (meta#588): the keeper's clock is its own, and only the status gates its game call.
  const construction = new ConstructionRepo(pool, clock);
  const keeper = gameClients !== null ? new ConstructionKeeper({ clients: gameClients, repo: construction, state, clock }) : null;
  if (constructionKeeper) keeper?.start();

  // Empties the market and observation stores when the game resets (meta#352).
  // Needs no game client and no armed autopilot; the first poll runs at once.
  const universeResetWatcher =
    universeReset !== undefined ? new UniverseResetWatcher({ pool, clock, statusUrl: universeReset.statusUrl }) : null;
  universeResetWatcher?.start();

  const anomalyScheduler =
    anomaly !== undefined
      ? new AnomalyScheduler({
          state,
          repo: anomalyRepo,
          checker: new AnomalyChecker(clock, state, marketIntel, events, gameClients === null ? null : () => gameClients.getEarnings(), tasks),
          webhook: anomaly.webhookUrl
            ? new WebhookDelivery({ url: anomaly.webhookUrl, format: anomaly.webhookFormat, telegramChatId: anomaly.telegramChatId ?? undefined })
            : null,
          events,
          clock,
          knobs,
          tasks,
          gameClients,
          intervalMs: anomaly.intervalMs,
          onAnomalyRecorded: () => scheduler?.requestReplan("anomaly"),
          copyDifferences:
            gameClients !== null ? new CopyDifferenceSource(gameClients, new CopyDifferenceCursor(pool)) : undefined,
        })
      : null;
  anomalyScheduler?.start();

  // Constructed last: it starts restoring the persisted state immediately, and
  // a restore that finds the autopilot armed starts the fleet loop above.
  const lifecycle = new AutopilotLifecycle({
    state,
    pool,
    clock,
    confirmed,
    startFleet: () => scheduler?.start(),
    stopFleet: async () => {
      await scheduler?.stop();
    },
  });

  // Every route is a tsoa controller (src/controllers). Each gets the
  // declaration its routePolicy entry names, and one with no entry refuses
  // startup. Mounted after the cors and body passthroughs, before notFound().
  // The ship and replan routes exist only with a fleet scheduler, the digest
  // only with anomaly detection; without its collaborator the request falls
  // through to notFound().
  const decisionDeps =
    gameClients !== null && mining !== undefined && planner !== null ? { pool, clock, clients: gameClients, knobs, state, tasks, planner } : null;
  app.locals[AUTOPILOT_LOCAL] = {
    state,
    lifecycle,
    events,
    tasks,
    pool,
    clock,
    scheduler,
    nextContract,
    confirmed,
    readShip: gameClients !== null ? (shipSymbol: string, timeoutMs?: number) => gameClients.getShip(shipSymbol, timeoutMs) : null,
    readShips: gameClients !== null ? (timeoutMs?: number) => gameClients.getShips(timeoutMs) : null,
    shipOrder,
    contractDecisions:
      decisionDeps !== null
        ? { list: () => listContractDecisions(decisionDeps), accept: (id: string, actor: string | null) => acceptByHand(decisionDeps, id, actor) }
        : null,
  };
  app.locals[EVENTS_LOCAL] = { events };
  app.locals[READ_QUEUES_LOCAL] = readQueues();
  const evaluationDeps =
    gameClients !== null && planner !== null
      ? {
          clients: gameClients,
          planner,
          tasks,
          contracts,
          marketIntel,
          clock,
          construction,
          stamps: () => readStamps(pool, confirmed),
          cycleState: (task: ShipTask) => confirmedCycleOf(task, state.getMode(), confirmed.runs(task.shipSymbol, task.cycleId)),
          purchaseSent: (shipSymbol: string, cycle: string | null) => purchaseWasSent(pool, shipSymbol, cycle),
        }
      : null;
  if (evaluationDeps !== null && scheduler !== null) {
    const press = createPress({ evaluation: evaluationDeps, pool, clock, state, lifecycle, scheduler, confirmed });
    (app.locals[AUTOPILOT_LOCAL] as AutopilotDeps).press = press;
  }
  app.locals[PLANNER_LOCAL] = {
    knobs,
    events,
    observations,
    scheduler,
    evaluate: evaluationDeps === null ? null : (symbols: string[]) => evaluateShips(evaluationDeps, symbols),
  };
  if (gameClients !== null) {
    const deps: ConstructionDeps = { clients: gameClients, repo: construction, marketIntel, clock };
    if (evaluationDeps !== null && planner !== null) {
      // meta#589: one source with the evaluation, so that the read gives no other reason than its proposals.
      deps.waitingFor = async (systemSymbol) => {
        try {
          return await waitingAtSite(evaluationDeps, systemSymbol);
        } catch (err) {
          if (!(err instanceof UpstreamCallError)) throw err;
          logFailure("construction_read_error", err);
          return null;
        }
      };
    }
    app.locals[CONSTRUCTION_LOCAL] = deps;
  }
  app.locals[OBSERVABILITY_LOCAL] = { anomalies: anomalyRepo, acknowledgements, events, clock };
  const omitted = new Set<string>();
  if (scheduler === null) {
    omitted.add("GET /api/automation/v1/autopilot/ships");
    omitted.add("GET /api/automation/v1/autopilot/ships/:shipSymbol");
    omitted.add("POST /api/automation/v1/autopilot/ships/:shipSymbol/manual");
    omitted.add("POST /api/automation/v1/autopilot/ships/:shipSymbol/autopilot");
    omitted.add("POST /api/automation/v1/autopilot/ships/:shipSymbol/pin");
    omitted.add("POST /api/automation/v1/autopilot/ships/:shipSymbol/unpin");
    omitted.add("POST /api/automation/v1/autopilot/ships/:shipSymbol/cycle");
    omitted.add("GET /api/automation/v1/autopilot/contracts");
    omitted.add("GET /api/automation/v1/autopilot/ship-proposal");
    omitted.add("POST /api/automation/v1/autopilot/ship-proposal/confirm");
    omitted.add("POST /api/automation/v1/autopilot/contracts/:contractId/accept");
    omitted.add("POST /api/automation/v1/autopilot/contracts/negotiate");
    omitted.add("GET /api/automation/v1/autopilot/ships/:shipSymbol/hand-control");
    omitted.add("POST /api/automation/v1/planner/replan");
    omitted.add("GET /api/automation/v1/planner/evaluation");
  }
  if (gameClients === null) {
    omitted.add("GET /api/automation/v1/construction/:systemSymbol");
    omitted.add("PUT /api/automation/v1/construction/:systemSymbol/ships");
  }
  if (anomalyScheduler === null) {
    omitted.add("GET /api/automation/v1/anomalies/digest");
    omitted.add("POST /api/automation/v1/anomalies/acknowledge");
    omitted.add("POST /api/automation/v1/anomalies/unacknowledge");
  }
  RegisterRoutes(declaring(app as unknown as Registrar, auth, routePolicy, omitted) as never);

  // Express' default 404 is an HTML page; every other answer from this service
  // is JSON, so a mistyped path shouldn't be the one a caller can't parse.
  // notFound() serves no resource, so it needs no declaration and never asks
  // the center.
  app.use(
    notFound((_req: express.Request, res: express.Response) => {
      res.status(404).json({ error: { message: "not found" } });
    })
  );

  // Two routes read upstream stores, and only stores: the evaluation (meta#192)
  // reads agent-service's copy and navigation-service's cache, never the game,
  // and the pin (meta#320) reads one ship of the copy; both answer an upstream
  // failure themselves. No other route calls an upstream service: they read Postgres or flip in-memory state, and
  // the game is only ever touched from a
  // scheduler tick, whose failures are classified and handled there. This used
  // to re-serve an `UpstreamCallError`'s status code, which was unreachable and
  // told a reader the opposite — that an operator's 401 might be the fleet's
  // own expired token rather than their session.
  //
  // A caller's malformed or oversized body is a caller's fault, reported by
  // express.json(), held until the route's guard let the caller in, then raised after it. Answer it as one, in the same
  // envelope, rather than as a 500 carrying the parser's own wording.
  const BODY_ERRORS: Record<string, [number, string]> = {
    "entity.parse.failed": [400, "malformed JSON body"],
    "entity.too.large": [413, "request body too large"],
  };
  const onError: express.ErrorRequestHandler = (err: Error & { type?: unknown }, _req, res, _next) => {
    // A public read's queue (meta#533): full, or the caller left before their turn.
    if (err instanceof CallerGone) return;
    if (err instanceof ReadQueueFull) {
      res.set("Retry-After", String(BUSY_RETRY_AFTER_SECONDS)).status(503).json({ error: { message: err.message } });
      return;
    }
    const bodyError = typeof err.type === "string" ? BODY_ERRORS[err.type] : undefined;
    if (bodyError !== undefined) {
      res.status(bodyError[0]).json({ error: { message: bodyError[1] } });
      return;
    }
    // tsoa refused the input of a controller route.
    if (err instanceof ValidateError) {
      const message = Object.values(err.fields).map((f) => f.message).join("; ");
      res.status(400).json({ error: { message } });
      return;
    }
    // A controller's own 4xx answer (meta#168; HttpError in controllers/support.ts). Matched by class, not by a
    // `status` field: body-parser errors carry one too. Not logged: it is the caller's mistake.
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: { message: err.message } });
      return;
    }
    // A lifecycle change that arrived after shutdown began. Retryable against
    // the next process, which restores whatever this one persisted.
    if (err instanceof LifecycleClosedError) {
      res.status(503).json({ error: { message: err.message } });
      return;
    }
    // Anything else is our defect, and its message is ours to read, not the
    // caller's: a Postgres or parser message names tables and encodings.
    console.error("automation-service: unhandled error", err);
    res.status(500).json({ error: { message: "internal error" } });
  };
  app.use(onError);

  /** Test hook: resolves once the reset check's first poll, and with it the predicted next reset, is in. */
  app.locals.firstResetPoll = () => universeResetWatcher?.firstPoll() ?? Promise.resolve();

  // Anomaly detection runs independent of autopilot arm/abort by
  // design, so /autopilot/abort can't stop them — tests that spin up many
  // short-lived apps in one process need an explicit way to stop these
  // background timers, or a leaked scheduler from an earlier test keeps
  // ticking against (and polluting) a later test's freshly-truncated tables.
  // Deliberately does NOT stop the fleet scheduler — that IS tied to
  // arm/abort, so a test that configures mining should POST /autopilot/abort.
  app.locals.stopBackgroundSchedulers = async () => {
    await Promise.all([anomalyScheduler?.stop(), retentionScheduler?.stop(), copyReconciler?.stop(), universeResetWatcher?.stop(), keeper?.stop()]);
  };

  // Test-only escape hatches from the real intervals — a test forces exactly
  // one deterministic tick instead of racing FakeClock jumps against
  // wall-clock ticks and then polling to find out what happened.
  //
  // Give the scheduler an interval long enough never to fire rather than
  // stopping it: `runOnce()` on a stopped loop throws, deliberately, because
  // silently not ticking is the bug these exist to prevent.
  app.locals.forceAnomalyTick = async () => {
    await anomalyScheduler?.forceTick();
  };
  // Deliberately only defined when there is a loop to drive. A hook that
  // resolves without ticking is the same silent no-op runOnce() now throws on,
  // so a test wiring an app with no mining config gets a TypeError naming the
  // hook rather than an assertion that passes for the wrong reason.
  if (scheduler !== null) {
    app.locals.forceFleetTick = async () => {
      await scheduler.forceTick();
    };
  }
  if (keeper !== null) {
    app.locals.forceConstructionTick = async () => {
      await keeper.forceTick();
    };
  }
  if (copyReconciler !== null) {
    app.locals.forceCopyReconcileTick = async () => {
      await copyReconciler.forceTick();
    };
  }

  const legacyScrub = new LegacyErrorTextScrubber(pool);
  appHandles.set(app, {
    autopilotRestored: lifecycle.restored,
    closeLifecycle: () => lifecycle.close(),
    startLegacyScrub: () => {
      void legacyScrub.start();
    },
    // The scrub's stop() returns at once rather than waiting out a batch, so
    // it never spends the shutdown deadline.
    stopSchedulers: async () => {
      await Promise.all([scheduler?.stop(), anomalyScheduler?.stop(), retentionScheduler?.stop(), copyReconciler?.stop(), universeResetWatcher?.stop(), keeper?.stop(), legacyScrub.stop()]);
    },
  });

  return app;
}

/**
 * The options the real server hands `createApp`, as a pure function of its config: the one place
 * that decides which background work production runs, so a test can prove the universe-reset
 * watcher and the copy reconcile are wired (a test app builds neither).
 */
export const productionAppOptions = (
  config: ServiceConfig,
  deps: { pool: Pool; authTokenSource: M2MTokenSource }
): AppOptions => ({
  pool: deps.pool,
  auth: createExpressAuth(config.introspection),
  mining: config,
  retention: { intervalMs: config.retentionIntervalMs },
  // Always on, like retention above it. Detection used to be
  // gated on ANOMALY_WEBHOOK_URL being set, which meant a deployment
  // with no webhook consumer ran no checks and served no digest — the
  // state production was actually in. The URL now only decides whether
  // anomalies are *also* posted somewhere.
  anomaly: {
    webhookUrl: config.anomalyWebhookUrl,
    webhookFormat: config.anomalyWebhookFormat,
    telegramChatId: config.anomalyTelegramChatId,
    intervalMs: config.anomalyIntervalMs,
  },
  copyReconcile: true,
  constructionKeeper: true,
  universeReset: { statusUrl: config.universeResetStatusUrl },
  corsAllowedOrigin: config.corsAllowedOrigin,
  authTokenSource: deps.authTokenSource,
});

if (require.main === module) {
  Promise.resolve()
    .then(() => {
      const config: ServiceConfig = configFromEnv();
      const pool = createPool(config.databaseUrl);
      return migrate(pool).then(async (knobClamps) => {
        // A boot that moved an operator's tuned value to fit tightened bounds
        // says so in the same audit trail every other knob change lands in.
        const bootLog = new EventLog(pool, systemClock);
        for (const clamp of knobClamps) await bootLog.append("knob_clamped", { ...clamp });
        // Resolved first so a missing AUTH_M2M_* variable fails before any port
        // is bound, then fetched once so a caller secret the center does not
        // recognise fails loudly now rather than as a 401 on every mining tick.
        const authTokenSource = resolveM2MTokenSource();
        if ((await fetchStartupToken(authTokenSource)) === "unknown-caller") {
          console.error(
            "automation-service failed to start: auth-service did not recognise this caller (check AUTH_M2M_CALLER_SECRET)"
          );
          process.exit(1);
        }
        const app = createApp(productionAppOptions(config, { pool, authTokenSource }));
        // Before listening, so the first request already sees the restored
        // state; a restore that fails exits 1 below and the orchestrator
        // retries, rather than serving a disarmed autopilot that should not be.
        await autopilotRestored(app);
        const server = serve(app, config.port, () => {
          console.log(`automation-service listening on http://localhost:${String(config.port)}`);
          // After listening, never before: on production this walks ~460k
          // rows, which must not stand between docker run and a healthy
          // /health (#45). It never throws; failures are logged and retried.
          startLegacyScrub(app);
        });
        installShutdownHandlers(
          process,
          () => shutdownGracefully(shutdownStepsFor(app, server, pool), SHUTDOWN_TIMEOUT_MS),
          (code) => process.exit(code)
        );
      });
    })
    .catch((err: unknown) => {
      console.error("automation-service failed to start:", err);
      process.exit(1);
    });
}
