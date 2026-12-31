import type { Pool } from "pg";
import { configFromEnv } from "../config";
import { productionAppOptions } from "../server";

/**
 * meta#352: the likeliest failure after merge is a watcher that never runs in
 * production, because the real server's options omit it. A test app builds no
 * watcher, so this is the one place that catches it before deploy.
 */
describe("productionAppOptions", () => {
  const saved = { ...process.env };

  beforeEach(() => {
    process.env = {
      ...saved,
      DATABASE_URL: "postgres://x",
      NAVIGATION_SERVICE_URL: "http://nav",
      AGENT_SERVICE_URL: "http://agent",
      FLEET_SERVICE_URL: "http://fleet",
      AUTH_INTROSPECTION_URL: "https://auth.internal/auth/v1/introspect",
      AUTH_INTROSPECTION_SECRET: "introspection-secret",
      AUTH_M2M_TOKEN_URL: "https://auth.internal/auth/v1/m2m-token",
      AUTH_M2M_CALLER_SECRET: "caller-secret",
    };
  });

  afterAll(() => {
    process.env = saved;
  });

  it("starts the universe-reset watcher on the derived status URL, and the copy reconcile", () => {
    const options = productionAppOptions(configFromEnv(), {
      pool: {} as Pool,
      authTokenSource: { getToken: () => Promise.resolve("t") },
    });

    expect(options.universeReset).toEqual({ statusUrl: "https://auth.internal/auth/v1/status" });
    expect(options.copyReconcile).toBe(true);
    expect(options.constructionKeeper).toBe(true);
    expect(options.retention).toBeDefined();
    expect(options.anomaly).toBeDefined();
  });
});
