import fs from "node:fs";
import path from "node:path";
import { ValidateError } from "@tsoa/runtime";
import { createExpressAuth } from "@v-m-pioneer-trading/clerk-client";
import type { NextFunction, Request, Response } from "express";
import type { Pool } from "pg";
import request from "supertest";
import { routePolicy } from "../auth";
import { createPool, migrate } from "../db";
import { createApp, type AppOptions } from "../server";
import { bearer, inProcessIntrospector } from "../testSupport/authTokens";
import { createTestApp } from "../testSupport/createTestApp";
import { databaseUrl } from "../testSupport/databaseUrl";
import { resetDatabase } from "../testSupport/resetDatabase";
import { createAppWithRoutes, type RouteOverrides } from "../testSupport/routeOverrides";

const V1 = "/api/automation/v1";

describe("the tsoa routes in createApp", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await resetDatabase(pool);
  });

  const build = (extra: Partial<Parameters<typeof createApp>[0]> = {}) =>
    createApp({ pool, auth: createExpressAuth(inProcessIntrospector), ...extra });
  const buildWithRoutes = (overrides: RouteOverrides) =>
    createAppWithRoutes({ pool, auth: createExpressAuth(inProcessIntrospector) }, overrides);

  it("reads neither a policy nor a registerRoutes option: the policy table and tsoa's routes are not the caller's to replace", () => {
    const registerRoutes = jest.fn();
    const options = { pool, auth: createExpressAuth(inProcessIntrospector), policy: {}, registerRoutes };
    expect(() => createApp(options as Parameters<typeof createApp>[0])).not.toThrow();
    expect(registerRoutes).not.toHaveBeenCalled();
  });

  it("does not type a policy or a registerRoutes option", () => {
    const base = { pool, auth: createExpressAuth(inProcessIntrospector) };
    // @ts-expect-error AppOptions has no policy: production code cannot replace the route policy
    const withPolicy: AppOptions = { ...base, policy: routePolicy };
    // @ts-expect-error AppOptions has no registerRoutes: production code cannot replace tsoa's routes
    const withRoutes: AppOptions = { ...base, registerRoutes: () => undefined };
    expect([withPolicy, withRoutes]).toHaveLength(2);
  });

  it("refuses startup when a registered route has no policy entry", () => {
    const withoutHealth = Object.fromEntries(Object.entries(routePolicy).filter(([key]) => key !== "GET /health")) as typeof routePolicy;
    expect(() => buildWithRoutes({ policy: withoutHealth })).toThrow(/route GET \/health declares no credential requirement/);
  });

  it("refuses startup for a route registered through the registrar that the policy does not list", () => {
    expect(() =>
      buildWithRoutes({
        registerRoutes: (registrar) => {
          (registrar.get as (path: string, h: unknown) => void)("/unlisted", () => undefined);
        },
      })
    ).toThrow(/route GET \/unlisted declares no credential requirement/);
  });

  it("does not register the ship route without a fleet scheduler: the request falls through to notFound()", async () => {
    const res = await request(createTestApp(pool)).get(`${V1}/autopilot/ships/MINING-1`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { message: "not found" } });
  });

  it("does not register the all-ships route without a fleet scheduler: the request falls through to notFound()", async () => {
    const res = await request(createTestApp(pool)).get(`${V1}/autopilot/ships`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { message: "not found" } });
  });

  it("does not register the replan route without a fleet scheduler: 404 without a header, the center never asked", async () => {
    let asked = 0;
    const app = build({
      auth: createExpressAuth({
        introspect: (token: string) => {
          asked += 1;
          return inProcessIntrospector.introspect(token);
        },
      }),
    });
    const res = await request(app).post(`${V1}/planner/replan`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { message: "not found" } });
    expect(asked).toBe(0);
  });

  it("answers a tsoa validation error in the service's error shape", async () => {
    const app = buildWithRoutes({
      policy: { ...routePolicy, "GET /throwaway": "ignore" },
      registerRoutes: (registrar) => {
        (registrar.get as (path: string, h: unknown) => void)("/throwaway", (_req: Request, _res: Response, next: NextFunction) => {
          next(new ValidateError({ "body.x": { message: "x is required", value: undefined } }, "bad input"));
        });
      },
    });
    const res = await request(app).get("/throwaway");
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: { message: "x is required" } });
  });

  it("reads limit itself: a repeated limit is the default, not a 400", async () => {
    const res = await request(createTestApp(pool)).get(`${V1}/autopilot/events?limit=1&limit=2`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ events: [] });
  });

  it("answers an arm mode outside the enum in the service's error shape", async () => {
    const res = await request(createTestApp(pool)).post(`${V1}/autopilot/arm`).set("Authorization", bearer()).send({ mode: "turbo" });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: { message: 'mode must be "live" or "shadow"' } });
  });
});

const sources = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return ["__tests__", "generated", "testSupport"].includes(entry.name) ? [] : sources(file);
    return file.endsWith(".ts") ? [file] : [];
  });

describe("server.ts", () => {
  it("is the only way production builds an app: no source file mentions the test-only route overrides", () => {
    const mentioning = sources(path.join(__dirname, "..")).filter((file) => /routeOverrides|createAppWithRoutes/.test(fs.readFileSync(file, "utf8")));
    expect(mentioning).toEqual([]);
  });

  it("registers no route inline: every route is a controller behind the policy table", () => {
    const source = fs.readFileSync(path.join(__dirname, "..", "server.ts"), "utf8");
    expect(source).not.toMatch(/\b(?:app|api)\.(?:get|post|put|patch|delete)\(/);
  });
});
