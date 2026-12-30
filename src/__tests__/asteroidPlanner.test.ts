import type { Pool } from "pg";
import { ContractRepo } from "../contractRepo";
import { createPool, migrate } from "../db";
import { createGameClients, UpstreamCallError, type MarketData, type ShipSnapshot, type WaypointSummary } from "../gameClients";
import { startStub } from "../testSupport/stubServers";
import { KnobRepo } from "../knobs";
import { MarketIntelRepo } from "../marketIntelRepo";
import { ObservationRepo } from "../observations";
import { Planner } from "../planner";
import type { MiningDecisionRecord } from "../plannerDecision";
import { replayDecision } from "../replay";
import { ShipTaskRepo, idleTask } from "../shipTaskRepo";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { fakeGameClients } from "../testSupport/fakeGameClients";
import { resetDatabase } from "../testSupport/resetDatabase";

// meta#532: the fleet's system has no ASTEROID_FIELD. Shape and types as X1-BQ73 has them.
const NOW = new Date("2026-01-01T00:00:00Z");

const waypoint = (symbol: string, type: string, x: number, traits: string[] = [], y = 0): WaypointSummary => ({
  symbol,
  type,
  x,
  y,
  traits: traits.map((t) => ({ symbol: t })),
});

const A1 = waypoint("X1-BQ73-A1", "PLANET", 0, ["MARKETPLACE"]);
const ED5C = waypoint("X1-BQ73-ED5C", "ENGINEERED_ASTEROID", 11, ["COMMON_METAL_DEPOSITS", "MARKETPLACE", "STRIPPED"]);
const H57 = waypoint("X1-BQ73-H57", "MOON", 29, ["MARKETPLACE"]);
const B39 = waypoint("X1-BQ73-B39", "ASTEROID", -90, ["MINERAL_DEPOSITS"]);
const B7 = waypoint("X1-BQ73-B7", "ASTEROID_BASE", -100, ["COMMON_METAL_DEPOSITS", "MARKETPLACE"]);
const WAYPOINTS = [A1, ED5C, H57, B39, B7];

const listing = (symbol: string, ...imports: string[]): MarketData => ({
  symbol,
  exchange: [{ symbol: "FUEL" }],
  imports: imports.map((s) => ({ symbol: s })),
});

const ROWS: Record<string, MarketData | "unread"> = {
  [A1.symbol]: listing(A1.symbol),
  [ED5C.symbol]: listing(ED5C.symbol),
  [H57.symbol]: listing(H57.symbol, "IRON_ORE"),
  [B7.symbol]: listing(B7.symbol, "QUARTZ_SAND"),
};

const MINER: ShipSnapshot = {
  symbol: "RADOMSKY-1",
  nav: { systemSymbol: "X1-BQ73", waypointSymbol: A1.symbol, status: "DOCKED", route: { arrival: NOW.toISOString() } },
  cooldown: { expiration: null },
  fuel: { current: 400, capacity: 400 },
  cargo: { units: 0, capacity: 40, inventory: [] },
  mounts: [{ symbol: "MOUNT_MINING_LASER_I" }, { symbol: "MOUNT_SURVEYOR_I" }],
};

describe("mining where the asteroids are not fields (meta#532)", () => {
  let pool: Pool;
  let planner: Planner;
  let waypoints: WaypointSummary[];
  let rows: Partial<Record<string, MarketData | "unread">>;
  let storedReads: string[];
  let credits: number;

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDatabase(pool);
    const clock = new FakeClock(NOW);
    waypoints = WAYPOINTS;
    rows = { ...ROWS };
    storedReads = [];
    credits = 1_000_000;
    const clients = fakeGameClients({
      getSystemWaypoints: () => Promise.resolve(waypoints),
      getAgent: () => Promise.resolve({ credits }),
      getStoredMarket: (symbol: string) => {
        storedReads.push(symbol);
        const row = rows[symbol];
        return row === "unread"
          ? Promise.reject(new UpstreamCallError("stored market unread", "unavailable"))
          : Promise.resolve(row ?? null);
      },
    });
    planner = new Planner(clients, new KnobRepo(pool), new ObservationRepo(pool, clock), new ContractRepo(pool, clock), new MarketIntelRepo(pool, clock), new ShipTaskRepo(pool, clock));
  });

  const decide = async (ship = MINER) => {
    const assignment = await planner.assignTarget({ ship, now: NOW, fleet: [ship] });
    return { assignment, detail: assignment.detail as unknown as MiningDecisionRecord & { asteroidsConsidered?: number } };
  };
  const candidate = (detail: MiningDecisionRecord, symbol: string) => detail.candidates.find((c) => c.waypoint === symbol);

  it("mines the engineered asteroid, counting the way on to the market that buys its ores", async () => {
    const { assignment, detail } = await decide();
    expect(assignment).toMatchObject({ kind: "mine", asteroidWaypoint: ED5C.symbol });
    expect(candidate(detail, ED5C.symbol)).toMatchObject({ reachable: true, distance: 11, returnDistance: 18 });
    // (11 + 18) / 30 per hour + 0.3 h overhead, 5000 per cycle.
    expect(candidate(detail, ED5C.symbol)?.score).toBeCloseTo(5000 / (29 / 30 + 0.3));
    expect(detail.asteroidsConsidered).toBe(2);
    expect(candidate(detail, B7.symbol)).toBeUndefined(); // an ASTEROID_BASE is not mined
  });

  it("reads each market's stored row once and no more", async () => {
    await decide();
    expect([...storedReads].sort()).toEqual([A1.symbol, B7.symbol, ED5C.symbol, H57.symbol].sort());
  });

  it("prefers a farther asteroid beside its buyer to a nearer one far from its buyer", async () => {
    const near = waypoint("X1-BQ73-NEAR", "ASTEROID", 10, ["PRECIOUS_METAL_DEPOSITS"]);
    const goldBuyer = waypoint("X1-BQ73-G", "PLANET", 150, ["MARKETPLACE"]);
    const beside = waypoint("X1-BQ73-BESIDE", "ASTEROID_FIELD", 30, ["COMMON_METAL_DEPOSITS"]);
    waypoints = [A1, near, goldBuyer, beside, H57];
    rows[goldBuyer.symbol] = listing(goldBuyer.symbol, "GOLD_ORE");
    expect((await decide()).assignment).toMatchObject({ asteroidWaypoint: beside.symbol });
  });

  it("offers no asteroid whose ores no market lists", async () => {
    rows[B7.symbol] = listing(B7.symbol);
    const { detail } = await decide();
    expect(candidate(detail, B39.symbol)).toEqual({ waypoint: B39.symbol, reachable: false, reason: "no-buyer" });
  });

  it.each<[string, () => void]>([
    ["a market's row cannot be read and no read one buys", () => (rows[B7.symbol] = "unread")],
    ["the asteroid has no deposit trait", () => (waypoints = [A1, ED5C, H57, { ...B39, traits: [] }, B7])],
  ])("counts the way back as long as the way out when %s", async (_name, change) => {
    change();
    const { detail } = await decide();
    const b39 = candidate(detail, B39.symbol);
    expect(b39).toMatchObject({ reachable: true, distance: 90 });
    expect(b39?.returnDistance).toBeUndefined();
    expect(b39?.score).toBeCloseTo(5000 / (180 / 30 + 0.3));
  });

  it("answers no mining without an error where there is no asteroid at all", async () => {
    waypoints = [A1, H57, B7];
    const { assignment, detail } = await decide();
    expect(assignment.kind).toBe("none");
    expect(detail).toMatchObject({ candidates: [], chosen: null, asteroidsConsidered: 0 });
  });

  it("keeps the way-out rule for an asteroid", async () => {
    // Too far to reach and leave again on a full tank.
    waypoints = [A1, waypoint("X1-BQ73-OUT", "ASTEROID", 300)];
    const { assignment, detail } = await decide();
    expect(assignment.kind).toBe("none");
    expect(candidate(detail, "X1-BQ73-OUT")).toMatchObject({ reachable: false, reason: "no-way-out" });
  });

  it("keeps the credit reserve for an asteroid", async () => {
    credits = 0;
    const { assignment, detail } = await decide();
    expect(assignment.kind).toBe("none");
    expect(candidate(detail, ED5C.symbol)).toMatchObject({ breachesReserveFloor: true });
  });

  it("records ten of many asteroids and still scores the one the ship is mining", async () => {
    const many = Array.from({ length: 25 }, (_, i) => waypoint(`X1-BQ73-M${String(i).padStart(2, "0")}`, "ASTEROID", 12 + i, ["COMMON_METAL_DEPOSITS"]));
    waypoints = [A1, H57, ...many];
    const { detail } = await decide();
    expect(detail.candidates).toHaveLength(10);
    expect(detail.asteroidsConsidered).toBe(25);
    const farthest = many[24].symbol;
    const shared = await planner.loadContext("X1-BQ73", [MINER]);
    const { current } = planner.evaluateShip({
      ship: MINER,
      task: { ...idleTask({ shipSymbol: MINER.symbol } as never), taskKind: "mining", phase: "SURVEY", asteroidWaypoint: farthest },
      taskContract: null,
      context: shared,
      accepted: [],
      marketIntel: [],
      claimedMarkets: new Set(),
      now: NOW,
    });
    expect(current).toMatchObject({ target: farthest });
    expect(current?.creditsPerHour).toBeGreaterThan(0);
  });

  it("replays a decision with the way to the buyer", async () => {
    const { detail } = await decide();
    const outcome = replayDecision({ id: 1, occurredAt: NOW, ...detail } as never, {});
    expect(outcome.replayedChoice).toBe(ED5C.symbol);
    const replayed = outcome.replayedCandidates.find((c) => c.waypoint === ED5C.symbol);
    expect(replayed?.score).toBeCloseTo(candidate(detail, ED5C.symbol)?.score ?? 0);
  });
});

describe("a refused action keeps the game's error code (meta#532)", () => {
  it("carries it on the error", async () => {
    const stub = await startStub(() => ({ status: 400, body: { error: { code: 4224, message: "exhausted" } } }));
    const clients = createGameClients({
      navigationServiceUrl: stub.url,
      agentServiceUrl: stub.url,
      fleetServiceUrl: stub.url,
      authTokenSource: { getToken: () => Promise.resolve("t") },
    });
    await expect(clients.forWork({ kind: "mining", cycle: "c", contract: null }).orbit("S")).rejects.toMatchObject({ gameCode: 4224 });
    await stub.close();
  });
});
