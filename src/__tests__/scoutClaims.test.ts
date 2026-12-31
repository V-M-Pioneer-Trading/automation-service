/**
 * @file meta#458: a market another ship's scout task already targets is not a scout candidate. Seams: the scheduler
 * tick (walk and replan) with a stub game, and `GET /planner/evaluation`. Real app, real Postgres.
 */

jest.mock("../gameClients", () => ({
  ...jest.requireActual<object>("../gameClients"),
  createGameClients: () =>
    jest.requireActual<{ delegatingClients: () => unknown }>("../testSupport/pauseHarness").delegatingClients(),
}));

import request from "supertest";
import { UpstreamCallError, type ShipSnapshot } from "../gameClients";
import { bearer } from "../testSupport/authTokens";
import { OTHER, Rig, SHIP, T0 } from "../testSupport/pauseHarness";

const HOME = "X1-TEST-HOME";
const STALEST = "X1-TEST-A";
const NEXT = "X1-TEST-B";

const rig = new Rig();
let ships: ShipSnapshot[];

beforeAll(() => rig.start());
afterAll(() => rig.stop());
beforeEach(async () => {
  await rig.reset();
  await rig.pool.query("UPDATE knob SET value = 5000 WHERE name = 'scout.creditsPerRefresh'");
  // Equally far from home, so staleness alone ranks them.
  rig.game.clients.getSystemWaypoints = () =>
    Promise.resolve([
      { symbol: STALEST, type: "PLANET", x: 10, y: 0, traits: [{ symbol: "MARKETPLACE" }] },
      { symbol: NEXT, type: "PLANET", x: -10, y: 0, traits: [{ symbol: "MARKETPLACE" }] },
      { symbol: HOME, type: "PLANET", x: 0, y: 0, traits: [] },
    ]);
  const home = { ...rig.game.ship, nav: { ...rig.game.ship.nav, waypointSymbol: HOME } };
  ships = [home, { ...home, symbol: OTHER }];
  rig.game.clients.getShips = () => Promise.resolve(structuredClone(ships));
  await intel(STALEST, 10);
  await intel(NEXT, 5);
});
afterEach(() => rig.close());

const intel = (waypoint: string, hoursAgo: number) =>
  rig.pool.query("INSERT INTO market_intel (waypoint, last_refreshed_at) VALUES ($1, $2)", [waypoint, new Date(T0.getTime() - hoursAgo * 3_600_000)]);

const pin = async (ship: string, kind: "mining" | "scout") => {
  await rig.tasks().getOrCreate(ship);
  await rig.tasks().setPin(ship, kind);
};
const idle = (ship: string) => pin(ship, "scout");
const enRoute = (ship: string) =>
  rig.seed({ taskKind: "scout", phase: "SCOUT_TRAVEL", asteroidWaypoint: STALEST, waitingUntil: new Date(T0.getTime() + 600_000) }, ship);
const targetOf = async (ship: string) => (await rig.one(ship)).asteroidWaypoint;
const arm = async () => {
  expect((await rig.arm()).status).toBe(200);
};

describe("one market, one scout (meta#458)", () => {
  it("sends the second scout to the next best market while the first flies to the stalest", async () => {
    await enRoute(SHIP);
    await idle(OTHER);
    await arm();
    await rig.tick();

    expect(await targetOf(OTHER)).toBe(NEXT);
    // Read from the stored ship tasks: no game call is added.
    expect(rig.game.dispatches()).toEqual([]);
    expect(rig.game.count("getFreshMarket")).toBe(0);
  });

  it.each(["the walk", "a replan"])("gives two idle ships different markets in one tick, through %s", async (path) => {
    await idle(SHIP);
    await idle(OTHER);
    await arm();
    if (path === "a replan") expect((await rig.replan()).status).toBe(200);
    await rig.tick();

    expect([await targetOf(SHIP), await targetOf(OTHER)]).toEqual([STALEST, NEXT]);
    expect(await rig.events("replan_executed")).toHaveLength(path === "a replan" ? 1 : 0);
  });

  it("frees the target when the first ship's task ends", async () => {
    // At the market and docked: this tick reads it and ends the task, then the second ship is planned.
    ships[0].nav = { ...ships[0].nav, waypointSymbol: STALEST, status: "DOCKED" };
    await rig.seed({ taskKind: "scout", phase: "SCOUT_REFRESH", asteroidWaypoint: STALEST }, SHIP);
    await pin(SHIP, "mining");
    await pin(OTHER, "mining"); // neither is planned to scout again
    await arm();
    await rig.tick();
    expect(await targetOf(SHIP)).toBeNull();

    await rig.pool.query("UPDATE market_intel SET last_refreshed_at = $2 WHERE waypoint = $1", [STALEST, new Date(T0.getTime() - 36_000_000)]);
    await idle(OTHER);
    await rig.tick();

    expect(await targetOf(OTHER)).toBe(STALEST);
  });

  it("frees the target when the first ship abandons it", async () => {
    ships[0].nav = { ...ships[0].nav, waypointSymbol: STALEST, status: "DOCKED" };
    await rig.seed({ taskKind: "scout", phase: "SCOUT_REFRESH", asteroidWaypoint: STALEST, failureCount: 2 }, SHIP);
    await pin(SHIP, "mining");
    await pin(OTHER, "mining");
    rig.game.clients.getFreshMarket = () => Promise.reject(new UpstreamCallError("refused", "rejected"));
    await arm();
    await rig.tick();
    expect(await targetOf(SHIP)).toBeNull();

    await idle(OTHER);
    await rig.tick();

    expect(await targetOf(OTHER)).toBe(STALEST);
  });

  it("frees the target when the operator takes the first ship", async () => {
    await enRoute(SHIP);
    expect((await rig.take(SHIP)).status).toBe(200);
    await idle(OTHER);
    await arm();
    await rig.tick();

    expect(await targetOf(OTHER)).toBe(STALEST);
  });

  it("claims nothing for a manual row that still holds its target", async () => {
    await enRoute(SHIP);
    await rig.seedManual(SHIP);
    await idle(OTHER);
    // Shadow leaves the manual row as it is, so the claim rule itself is what frees the market.
    expect((await rig.arm("shadow")).status).toBe(200);
    await rig.tick();

    expect((await rig.events("planner_shadow_assignment")).map((e) => e.detail.scoutWaypoint)).toEqual([STALEST]);
  });

  it("claims nothing for the row of a ship that is not in the fleet", async () => {
    await enRoute("GONE-9");
    await idle(OTHER);
    ships = [ships[1]];
    // Shadow: a live tick would end that task (meta#372), so only the claim rule frees the market here.
    expect((await rig.arm("shadow")).status).toBe(200);
    await rig.tick();

    expect((await rig.events("planner_shadow_assignment")).map((e) => e.detail.scoutWaypoint)).toEqual([STALEST]);
  });

  it("tells a pinned scout with every market claimed `none`, once", async () => {
    await enRoute(SHIP);
    ships.push({ ...ships[0], symbol: "THIRD-3" });
    await rig.seed({ taskKind: "scout", phase: "SCOUT_TRAVEL", asteroidWaypoint: NEXT, waitingUntil: new Date(T0.getTime() + 600_000) }, "THIRD-3");
    await idle(OTHER);
    await arm();
    await rig.tick(3);

    expect(await targetOf(OTHER)).toBeNull();
    expect(await rig.events("planner_no_viable_target")).toHaveLength(1);
  });

  it("shows the same choice in Evaluate, and keeps the score of a ship's own target", async () => {
    await enRoute(SHIP);
    await idle(OTHER);

    const res = await request(rig.app).get(`/api/automation/v1/planner/evaluation?ships=${OTHER},${SHIP}`).set("Authorization", bearer());

    expect(res.status).toBe(200);
    const [other, first] = (res.body as { evaluations: { current: { creditsPerHour: number | null } | null; options: { kind: string; target: string }[] }[] }).evaluations;
    expect(other.options.find((o) => o.kind === "scout")?.target).toBe(NEXT);
    expect(first.options.find((o) => o.kind === "scout")?.target).toBe(STALEST);
    expect(first.current?.creditsPerHour).toEqual(expect.any(Number));
    expect(rig.game.dispatches()).toEqual([]);
    expect(rig.game.count("getFreshMarket")).toBe(0);
  });
});
