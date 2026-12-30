import { Controller, Extension, Get, Path, Post, Put, Query, Request, Response, Route, Tags } from "@tsoa/runtime";
import type { Request as ExpressRequest, Response as ExpressResponse } from "express";
import { actorOf, kindOf } from "@v-m-pioneer-trading/clerk-client";
import { SCOPE_PLANNER_ADVISE } from "../auth";
import { MAX_EVALUATED_SHIPS, type ShipEvaluation } from "../evaluation";
import { logFailure } from "../failureDetail";
import { CopyNotFilledError, UpstreamCallError } from "../gameClients";
import { isKnobClass, KnobClassForbiddenError, KnobNotFoundError, KnobOutOfRangeError, type Knob, type KnobClass } from "../knobs";
import { priorsFromKnobs, type CalibratedModel } from "../observations";
import { goneOf, HttpError, plannerOf, readQueuesOf, type ErrorBody } from "./support";

export interface KnobsAnswer {
  knobs: Knob[];
}

export interface KnobAnswer {
  knob: Knob;
}

export interface ModelAnswer {
  model: CalibratedModel;
}

export interface ReplanAnswer {
  requested: true;
}

export interface EvaluationAnswer {
  /** One entry per asked ship, in the asked order, duplicates left out. */
  evaluations: ShipEvaluation[];
}

/** A SpaceTraders ship symbol as Evaluate accepts it; anything else never reaches a read. */
const SHIP_SYMBOL_PATTERN = /^[A-Z0-9][A-Z0-9-]{0,63}$/;

/**
 * Two kinds of caller may tune, and they are not trusted equally.
 *
 * Both need `planner:advise` (not `fleet:control`; decision 22). An operator may then write any class. A
 * machine (the AI supervisor, on its Clerk M2M token) may write `policy`
 * only: the class model is a fence around *it*, and a fence enforced only by
 * which knobs it is shown is not a fence: nothing stopped it naming
 * `anomaly.errorRateThreshold` and resolving "the error alarm fired" by
 * making the error alarm unable to fire.
 *
 * "Machine" is the center's `kind`, never the `sub` prefix and never which
 * header was sent. Only an explicit operator is unfenced, so a `kind` this
 * code does not know fails toward the narrower set.
 */
const machineWritableClasses: readonly KnobClass[] = ["policy"];

/**
 * Reads are public. Query and body are read here, not bound by tsoa: a typed
 * binding would answer its own 400 where this service answers its own message
 * (tsoa.json documents the bodies).
 */
@Route("api/automation/v1/planner")
@Tags("planner")
export class PlannerController extends Controller {
  /**
   * The tunable knobs. `?class=policy` is how the AI supervisor asks for exactly
   * the knobs it is allowed to write. Serving the filter here rather than
   * trusting the caller to filter means the restriction holds even if a client
   * forgets it.
   */
  @Extension("x-auth", "public")
  @Get("knobs")
  @Response<ErrorBody>(400, 'class must be "model", "policy" or "alert"')
  @Response<ErrorBody>(503, "too many reads are waiting: Retry-After says when to ask again")
  public async listKnobs(@Request() req: ExpressRequest, @Query("class") requested?: unknown): Promise<KnobsAnswer> {
    const { knobs } = plannerOf(req);
    if (requested !== undefined && !isKnobClass(requested)) {
      throw new HttpError(400, 'class must be "model", "policy" or "alert"');
    }
    return await readQueuesOf(req).stored.run(goneOf(req), async () => ({
      knobs: requested === undefined ? await knobs.getAll() : await knobs.getByClass(requested),
    }));
  }

  /** Sets one knob to a finite number. The body is `{ "value": number }`. A machine caller may write `policy` knobs only. */
  @Extension("x-auth", SCOPE_PLANNER_ADVISE)
  @Put("knobs/{name}")
  @Response<ErrorBody>(400, "value must be a finite number; out of range")
  @Response<ErrorBody>(403, "the caller's kind may not write this knob's class")
  @Response<ErrorBody>(404, "no such knob")
  public async setKnob(@Request() req: ExpressRequest, @Path() name: string): Promise<KnobAnswer> {
    const value: unknown = (req.body as { value?: unknown } | undefined)?.value;
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new HttpError(400, "value must be a finite number");
    }
    const res = req.res as ExpressResponse;
    const { knobs, events, scheduler } = plannerOf(req);
    try {
      const { knob, previousValue } = await knobs.set(name, value, kindOf(res) === "operator" ? undefined : machineWritableClasses);
      await events.append("knob_changed", {
        name,
        previousValue,
        newValue: knob.value,
        // The caller's verified sub: `user_...` for an operator, `mch_...` for a machine.
        actor: actorOf(res),
      });
      scheduler?.requestReplan("knob_change");
      return { knob };
    } catch (err) {
      if (err instanceof KnobNotFoundError) throw new HttpError(404, err.message);
      if (err instanceof KnobOutOfRangeError) throw new HttpError(400, err.message);
      // 403, not 401: the credential is valid, it simply does not reach this class of knob. Re-authenticating would not help.
      if (err instanceof KnobClassForbiddenError) throw new HttpError(403, err.message);
      throw err;
    }
  }

  /**
   * What the planner currently believes about the universe, and whether each
   * belief was measured or assumed. The single most useful thing to look at
   * when a ship goes somewhere surprising.
   */
  @Extension("x-auth", "public")
  @Response<ErrorBody>(503, "too many reads are waiting: Retry-After says when to ask again")
  @Get("model")
  public async plannerModel(@Request() req: ExpressRequest): Promise<ModelAnswer> {
    const { observations, knobs } = plannerOf(req);
    return await readQueuesOf(req).stored.run(goneOf(req), async () => ({
      model: await observations.calibrate(priorsFromKnobs(await knobs.getValues())),
    }));
  }

  /**
   * What each kind of work is worth to each named ship now, and what the ship is doing (meta#192): `?ships=A,B,C`, at
   * most 100 distinct symbols, answered in the asked order. Per ship, one option per kind of work that has something
   * worthwhile (mining, contract, scout), best first and at most three, scored as the planner scores them
   * (`creditsPerHour` is its weighted currency, `differencePercent` the gap to the best). `status` says why a ship has no
   * options: `manual` (the operator flies it), `unknown-ship` (not in the stored copy), `system-not-charted` (its
   * system's waypoints are not stored; nothing is walked for it). A read: nothing is assigned, written or logged, and
   * no SpaceTraders call is made: ships come from agent-service's stored copy and waypoints from navigation-service's
   * cache. Public, like every read: it reads stores only and uses this service's own machine token, never the caller's header. Served only when the service has a fleet scheduler.
   */
  @Extension("x-auth", "public")
  @Get("evaluation")
  @Response<ErrorBody>(400, "ships must be a comma-separated list of 1 to 100 distinct ship symbols")
  @Response<ErrorBody>(502, "a store the evaluation reads did not answer")
  @Response<ErrorBody>(503, "the stored copy does not exist yet, or too many reads are waiting: then Retry-After says when to ask again")
  public async plannerEvaluation(@Request() req: ExpressRequest, @Query("ships") ships?: unknown): Promise<EvaluationAnswer> {
    this.setHeader("Cache-Control", "no-store");
    const symbols = typeof ships === "string" ? [...new Set(ships.split(","))] : [];
    // Before any read: a bad list never costs an upstream request.
    if (symbols.length === 0 || symbols.length > MAX_EVALUATED_SHIPS || !symbols.every((s) => SHIP_SYMBOL_PATTERN.test(s))) {
      throw new HttpError(400, `ships must be a comma-separated list of 1 to ${String(MAX_EVALUATED_SHIPS)} distinct ship symbols`);
    }
    const { evaluate } = plannerOf(req);
    // The route is not registered without a scheduler (server.ts): reaching this is a wiring error.
    if (evaluate === null) throw new Error("evaluation served without a fleet scheduler");
    try {
      return { evaluations: await readQueuesOf(req).evaluation.run(goneOf(req), () => evaluate(symbols)) };
    } catch (err) {
      if (!(err instanceof UpstreamCallError)) throw err;
      logFailure("planner_evaluation_error", err);
      // `getShips` classifies the copy's own 503 (not filled once yet); a 503 from any other store is a failed read like the rest. Anything else is a failed read, worded without the upstream's text.
      if (err instanceof CopyNotFilledError) throw new HttpError(503, "the stored copy does not exist yet; try again shortly");
      throw new HttpError(502, "a store the evaluation reads did not answer");
    }
  }

  /** Asks the fleet scheduler to replan now. Served only when the service has a fleet scheduler (mining configured). */
  @Extension("x-auth", SCOPE_PLANNER_ADVISE)
  @Post("replan")
  public replan(@Request() req: ExpressRequest): ReplanAnswer {
    const { scheduler } = plannerOf(req);
    // The route is not registered without a scheduler (server.ts): reaching this is a wiring error.
    if (scheduler === null) throw new Error("replan served without a fleet scheduler");
    scheduler.requestReplan("manual");
    return { requested: true };
  }
}
