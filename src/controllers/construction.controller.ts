import { Controller, Extension, Get, Path, Put, Request, Response, Route, Tags } from "@tsoa/runtime";
import type { Request as ExpressRequest, Response as ExpressResponse } from "express";
import { actorOf } from "@v-m-pioneer-trading/clerk-client";
import { SCOPE_FLEET_CONTROL } from "../auth";
import { MAX_CONSTRUCTION_SHIPS, readConstruction, type ConstructionAnswer, type ConstructionDeps } from "../construction";
import { logFailure } from "../failureDetail";
import { UpstreamCallError } from "../gameClients";
import { goneOf, HttpError, readQueuesOf, type ErrorBody } from "./support";

export const CONSTRUCTION_LOCAL = "constructionDeps";
const constructionOf = (req: ExpressRequest): ConstructionDeps => req.app.locals[CONSTRUCTION_LOCAL] as ConstructionDeps;

export interface ConstructionShipsAnswer {
  systemSymbol: string;
  ships: number;
}

/** A SpaceTraders system symbol, sector and system. */
const SYSTEM_SYMBOL_PATTERN = /^[A-Z0-9]{1,32}-[A-Z0-9]{1,32}$/;

function requireSystem(systemSymbol: string): void {
  if (!SYSTEM_SYMBOL_PATTERN.test(systemSymbol)) throw new HttpError(400, "not a system symbol");
}

/** A construction site as a project of its system (meta#588). */
@Route("api/automation/v1/construction")
@Tags("construction")
export class ConstructionController extends Controller {
  /**
   * The system's construction project, null in a system without a site: what is built, each material with its state, the
   * least the rest costs, what was supplied in the last 6 hours and how many ships are set on it. `supplied` comes from
   * changes of the stored count, up to the site's `readAt`. Its `since` can be older than 6 hours: a rise found after
   * nobody read the site counts from when the earlier count was last seen. Null where nobody read it within the 6 hours. From stored data only: never a game call.
   */
  @Extension("x-auth", "public")
  @Get("{systemSymbol}")
  @Response<ErrorBody>(400, "not a system symbol")
  @Response<ErrorBody>(502, "a store the project reads did not answer")
  @Response<ErrorBody>(503, "too many reads are waiting: Retry-After says when to ask again")
  public async constructionProject(@Request() req: ExpressRequest, @Path() systemSymbol: string): Promise<ConstructionAnswer> {
    this.setHeader("Cache-Control", "no-store");
    requireSystem(systemSymbol);
    try {
      return await readQueuesOf(req).construction.run(goneOf(req), () => readConstruction(constructionOf(req), systemSymbol));
    } catch (err) {
      if (!(err instanceof UpstreamCallError)) throw err;
      logFailure("construction_read_error", err);
      throw new HttpError(502, "a store the project reads did not answer");
    }
  }

  /**
   * How many ships work on the system's site, 0 to 5, 0 by default. The body is `{ "ships": number }`. An event only when
   * it changes. While it is above 0 and the autopilot is armed, the service reads the site again at most every 5 minutes.
   */
  @Extension("x-auth", SCOPE_FLEET_CONTROL)
  @Put("{systemSymbol}/ships")
  @Response<ErrorBody>(400, "ships must be a whole number from 0 to 5; not a system symbol")
  public async setConstructionShips(@Request() req: ExpressRequest, @Path() systemSymbol: string): Promise<ConstructionShipsAnswer> {
    requireSystem(systemSymbol);
    const ships: unknown = (req.body as { ships?: unknown } | undefined)?.ships;
    if (typeof ships !== "number" || !Number.isInteger(ships) || ships < 0 || ships > MAX_CONSTRUCTION_SHIPS) {
      throw new HttpError(400, `ships must be a whole number from 0 to ${String(MAX_CONSTRUCTION_SHIPS)}`);
    }
    await constructionOf(req).repo.setShips(systemSymbol, ships, actorOf(req.res as ExpressResponse));
    return { systemSymbol, ships };
  }
}
