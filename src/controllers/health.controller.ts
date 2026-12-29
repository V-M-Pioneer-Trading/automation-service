import { Controller, Extension, Get, Request, Response, Route, Tags } from "@tsoa/runtime";
import type { Request as ExpressRequest } from "express";
import { autopilotOf, HttpError, type ErrorBody } from "./support";

/** How old the last completed scheduler tick may be while armed (meta#48). A healthy tick takes seconds. */
const HEARTBEAT_STALE_MS = 5 * 60_000;

export interface HealthStatus {
  status: "ok";
}

/**
 * Liveness. Mounted bare for local dev/compose and under /api/automation
 * because production CloudFront only routes requests matching a configured
 * path pattern. Credentials are ignored (routePolicy in auth.ts): the header
 * is never read and auth-service is never asked, so these keep answering
 * while it is down.
 */
@Route("")
@Tags("operational")
export class HealthController extends Controller {
  /** Liveness check. */
  @Extension("x-auth", "public")
  @Get("health")
  public health(): HealthStatus {
    return this.ok();
  }

  /** Liveness check on the production path prefix. */
  @Extension("x-auth", "public")
  @Get("api/automation/health")
  public apiHealth(): HealthStatus {
    return this.ok();
  }

  /**
   * Dead-man switch: 503 while armed with no completed scheduler tick. A host
   * timer asks this and reports to CloudWatch only on success. Not behind
   * CloudFront: it is reachable on the container network only.
   */
  @Extension("x-auth", "public")
  @Response<ErrorBody>(503, "Armed, and no scheduler tick has completed recently")
  @Get("api/automation/heartbeat")
  public heartbeat(@Request() req: ExpressRequest): HealthStatus {
    // Set up front: a thrown 503 must not be cacheable either.
    req.res?.setHeader("Cache-Control", "no-store");
    const { state, scheduler, clock } = autopilotOf(req);
    if (state.getStatus() !== "armed") return { status: "ok" };
    const last = scheduler?.lastTickCompletedAt ?? null;
    if (last !== null && clock.now().getTime() - last.getTime() <= HEARTBEAT_STALE_MS) return { status: "ok" };
    throw new HttpError(503, "autopilot armed, but no scheduler tick has completed in the last 5 minutes");
  }

  // Every response is live state, never cacheable.
  private ok(): HealthStatus {
    this.setHeader("Cache-Control", "no-store");
    return { status: "ok" };
  }
}
