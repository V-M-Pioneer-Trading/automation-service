/**
 * @file What the tsoa controllers share: where the app's collaborators live
 * (tsoa instantiates controllers itself, so they cannot take constructor
 * arguments), and the helpers they share.
 */

import type { Request } from "express";
import type { Pool } from "pg";
import type { AutopilotLifecycle } from "../autopilotLifecycle";
import type { ConfirmedCycles } from "../confirmedCycles";
import type { AutopilotState } from "../autopilotState";
import type { AnomalyRepo } from "../anomaly";
import type { AnomalyAcknowledgements } from "../anomalyAcknowledgement";
import type { Clock } from "../clock";
import type { ContractDecision, HandAcceptAnswer } from "../contractDecisions";
import type { ShipEvaluation } from "../evaluation";
import type { ShipOrderKeeper } from "../shipOrder";
import type { EventLog } from "../eventLog";
import type { ShipSnapshot } from "../gameClients";
import type { KnobRepo } from "../knobs";
import type { Press } from "../press";
import type { NextContractKeeper } from "../nextContract";
import type { Gone, ReadQueues } from "../readQueue";
import type { ObservationRepo } from "../observations";
import type { FleetScheduler } from "../scheduler";
import type { ShipTaskRepo } from "../shipTaskRepo";

/** The error envelope every answer from this service uses. */
export interface ErrorBody {
  error: { message: string };
}

/**
 * How a controller answers a 4xx (meta#168): throw this, and `onError` (server.ts) sends
 * `{ error: { message } }` on `status`. The controller's return type then stays
 * the success body, and the 4xx is declared with `@Response<ErrorBody>`.
 * `message` is sent verbatim, so it must be safe for the caller to read.
 */
export class HttpError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 502 | 503,
    message: string
  ) {
    super(message);
  }
}

export const READ_QUEUES_LOCAL = "readQueues";

/** The queues of the public reads (meta#533). */
export const readQueuesOf = (req: Request): ReadQueues => req.app.locals[READ_QUEUES_LOCAL] as ReadQueues;

/** Whether the caller has hung up. */
export const goneOf = (req: Request): Gone => () => req.socket.destroyed;

/**
 * Whether the request came in through the edge proxy (meta#533): the edge proxy marks what it passes on with
 * `X-Forwarded-For` (an empty value counts), and the services' own calls carry none. The edge must keep setting it.
 * It decides only whether the hand-control verdict waits, never who may read.
 */
export const isPublicRead = (req: Request): boolean => req.headers["x-forwarded-for"] !== undefined;

/** What the autopilot controller needs from the app (server.ts puts it in app.locals). */
export interface AutopilotDeps {
  state: AutopilotState;
  lifecycle: AutopilotLifecycle;
  events: EventLog;
  tasks: ShipTaskRepo;
  /** For the manual-control routes, which write the flag and its event in one transaction. */
  pool: Pool;
  clock: Clock;
  /** Take awaits `settled()` (meta#191). Null without mining config; the ship routes are then not registered. */
  scheduler: FleetScheduler | null;
  /** The next contract (meta#511): the read's part, the press, and what pause, abort and take wait for. Null without mining config. */
  nextContract: NextContractKeeper | null;
  /** The running confirmed cycles (meta#484). */
  confirmed: ConfirmedCycles;
  /** The press that confirms one cycle (meta#484). Absent without mining config; the route is then not registered. */
  press?: Press;
  /** One ship of the stored copy (meta#320): what a pin checks the kind against. Null without mining config, like `scheduler`. */
  readShip: ((shipSymbol: string, timeoutMs?: number) => Promise<ShipSnapshot>) | null;
  /** Every ship of the stored copy, one read (meta#355): what the task reads take `unable` from. Null without mining config. */
  readShips: ((timeoutMs?: number) => Promise<ShipSnapshot[]>) | null;
  /** The proposed ship and its order (meta#518): the read and the press. Null without mining config; the routes are then not registered. */
  shipOrder: ShipOrderKeeper | null;
  /** The Contracts read and the hand accept (meta#193). Null without mining config; the two routes are then not registered. */
  contractDecisions: { list: () => Promise<ContractDecision[]>; accept: (contractId: string, actor: string | null) => Promise<HandAcceptAnswer> } | null;
}

export const AUTOPILOT_LOCAL = "autopilotDeps";

export const autopilotOf = (req: Request): AutopilotDeps => req.app.locals[AUTOPILOT_LOCAL] as AutopilotDeps;

/** What the events controller needs from the app. */
export interface EventsDeps {
  events: EventLog;
}

export const EVENTS_LOCAL = "eventsDeps";

export const eventsOf = (req: Request): EventsDeps => req.app.locals[EVENTS_LOCAL] as EventsDeps;

/** What the planner controller needs. `scheduler` is null without mining config; the replan route is then not registered at all. */
export interface PlannerDeps {
  knobs: KnobRepo;
  events: EventLog;
  observations: ObservationRepo;
  scheduler: FleetScheduler | null;
  /** Evaluate (meta#192): the symbols are distinct and valid. Null without mining config; the route is then not registered. */
  evaluate: ((symbols: string[]) => Promise<ShipEvaluation[]>) | null;
}

export const PLANNER_LOCAL = "plannerDeps";

export const plannerOf = (req: Request): PlannerDeps => req.app.locals[PLANNER_LOCAL] as PlannerDeps;

/** What the observability controller needs. */
export interface ObservabilityDeps {
  anomalies: AnomalyRepo;
  acknowledgements: AnomalyAcknowledgements;
  events: EventLog;
  clock: Clock;
}

export const OBSERVABILITY_LOCAL = "observabilityDeps";

export const observabilityOf = (req: Request): ObservabilityDeps => req.app.locals[OBSERVABILITY_LOCAL] as ObservabilityDeps;

/** A positive finite number from a query string, capped at `max`; anything else is `fallback`. */
export const clampLimit = (raw: unknown, fallback: number, max: number): number => {
  const parsed = typeof raw === "string" ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, max) : fallback;
};
