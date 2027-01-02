import fs from "node:fs";
import path from "node:path";
import { createExpressAuth } from "@v-m-pioneer-trading/clerk-client";
import type { Pool } from "pg";
import request from "supertest";
import { createPool, migrate } from "../db";
import { loadRoutine, type Routine } from "../routine";
import { createApp } from "../server";
import type { TaskKind } from "../shipTaskRepo";
import { inProcessIntrospector } from "../testSupport/authTokens";
import { databaseUrl } from "../testSupport/databaseUrl";

/** The public read of the loaded routines (meta#628). It reads memory, so no test here needs a database. */
const ROUTE = "/api/automation/v1/autopilot/routines";

interface AnsweredStep {
  name: string;
  action?: string;
  place?: string | null;
  then?: string;
  cases?: { condition: string | null; then: string }[];
}
interface Answer {
  routines: { kind: string; steps: AnsweredStep[] }[];
}

/** Every kind of work. A new `TaskKind` does not compile until it is named here, and then the read has to list it. */
const KINDS: Record<TaskKind, true> = { mining: true, siphon: true, contract: true, scout: true, construction: true, trade: true };

/** Every built-in routine of `src/`, found by file name, so that a new one is held to the answer without an edit here. */
function builtIns(): Map<string, Routine> {
  const src = path.join(__dirname, "..");
  const found = new Map<string, Routine>();
  for (const file of fs.readdirSync(src).filter((name) => /Routines?\.ts$/.test(name))) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- the files are found at run time
    const exported = require(path.join(src, file)) as Record<string, unknown>;
    for (const [name, value] of Object.entries(exported)) {
      if (name.endsWith("Routine")) found.set(name.slice(0, -"Routine".length), value as Routine);
    }
  }
  return found;
}

/** What the document says runs: `continue` is the next step, and the end is `end`. */
function stepsOf(routine: Routine): AnsweredStep[] {
  const names = routine.do.map((entry) => Object.keys(entry)[0]);
  return routine.do.map((entry, index) => {
    const [name, task] = Object.entries(entry)[0];
    const target = (then = "continue") => (then === "continue" ? (names[index + 1] ?? "end") : then);
    if ("call" in task) return { name, action: task.call, place: task.with?.place ?? null, then: target(task.then) };
    return {
      name,
      cases: task.switch.map((entry) => {
        const [rule] = Object.values(entry);
        return { condition: rule.when ?? null, then: target(rule.then) };
      }),
    };
  });
}

describe("GET /autopilot/routines", () => {
  // The app needs its tables to start; the route itself reads none.
  let pool: Pool;
  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });
  afterAll(async () => {
    await pool.end();
  });

  const app = (auth = createExpressAuth(inProcessIntrospector)) => createApp({ pool, auth });
  const read = async () => (await request(app()).get(ROUTE)).body as Answer;

  it("answers every built-in routine as it is written", async () => {
    const written = builtIns();
    const { routines } = await read();
    const kinds = Object.keys(KINDS).sort();
    expect([...written.keys()].sort()).toEqual(kinds);
    expect(routines.map((r) => r.kind).sort()).toEqual(kinds);
    expect(Object.fromEntries(routines.map((r) => [r.kind, r.steps]))).toEqual(
      Object.fromEntries([...written].map(([kind, routine]) => [kind, stepsOf(routine)]))
    );
  });

  it("serves a visitor with no header, and never asks the center about a header that rides along", async () => {
    const introspect = jest.fn((token: string) => inProcessIntrospector.introspect(token));
    const server = app(createExpressAuth({ introspect }));
    const anonymous = await request(server).get(ROUTE);
    expect(anonymous.status).toBe(200);
    const stale = await request(server).get(ROUTE).set("Authorization", "Bearer test-token-expired");
    expect(stale.status).toBe(200);
    expect(stale.body).toEqual(anonymous.body);
    expect(introspect).not.toHaveBeenCalled();
  });

  it("gives the mining loops in the shape the site reads them", async () => {
    const mining = (await read()).routines.find((r) => r.kind === "mining");
    expect(mining?.steps).toContainEqual({ name: "EXTRACT", action: "extract", place: null, then: "filling" });
    expect(mining?.steps).toContainEqual({
      name: "filling",
      cases: [
        { condition: "cargoFull", then: "TRAVEL_TO_MARKET" },
        { condition: null, then: "SURVEY" },
      ],
    });
    expect(mining?.steps).toContainEqual({
      name: "emptying",
      cases: [
        { condition: "holdEmpty", then: "end" },
        { condition: null, then: "TRAVEL_TO_MARKET" },
      ],
    });
  });

  it("answers the routine that was loaded, with the way on that a decision without a default takes", async () => {
    loadRoutine("scout", {
      do: [
        { SCOUT_TRAVEL: { call: "goTo", with: { place: "assignedMarket" } } },
        { check: { switch: [{ skip: { when: "holdEmpty", then: "end" } }] } },
        { SCOUT_REFRESH: { call: "readMarket", with: { place: "assignedMarket" } } },
      ],
    });
    const scout = (await read()).routines.find((r) => r.kind === "scout");
    expect(scout?.steps).toEqual([
      { name: "SCOUT_TRAVEL", action: "goTo", place: "assignedMarket", then: "check" },
      {
        name: "check",
        cases: [
          { condition: "holdEmpty", then: "end" },
          { condition: null, then: "SCOUT_REFRESH" },
        ],
      },
      { name: "SCOUT_REFRESH", action: "readMarket", place: "assignedMarket", then: "end" },
    ]);
  });
});
