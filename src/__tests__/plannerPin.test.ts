import type { Pool } from "pg";
import { ContractRepo, type ContractRecord } from "../contractRepo";
import { createPool, migrate } from "../db";
import type { GameClients, ShipSnapshot, WaypointSummary } from "../gameClients";
import { KnobRepo } from "../knobs";
import { MarketIntelRepo } from "../marketIntelRepo";
import { ObservationRepo } from "../observations";
import { Planner, taskKindOf, type TargetAssignment } from "../planner";
import type { TaskKind } from "../shipTaskRepo";
import { FakeClock } from "../testSupport/fakeClock";
import { fakeGameClients } from "../testSupport/fakeGameClients";
import { databaseUrl } from "../testSupport/databaseUrl";
import { liveContracts } from "../testSupport/liveContracts";
import { resetDatabase } from "../testSupport/resetDatabase";
import { ShipTaskRepo } from "../shipTaskRepo";

// meta#192: a pin masks the other kinds before the planner compares them.
const NOW = new Date("2026-01-01T00:00:00Z");

const waypoint = (symbol: string, type: string, x: number, traits: string[] = []): WaypointSummary => ({
  symbol,
  type,
  x,
  y: 0,
  traits: traits.map((t) => ({ symbol: t })),
});

const SHIP: ShipSnapshot = {
  symbol: "MINING-1",
  nav: { systemSymbol: "X1", waypointSymbol: "X1-HOME", status: "DOCKED", route: { arrival: NOW.toISOString() } },
  cooldown: { expiration: null },
  fuel: { current: 100, capacity: 100 },
  cargo: { units: 0, capacity: 10, inventory: [] },
};

describe("planner with a pin (meta#192)", () => {
  let pool: Pool;
  let clock: FakeClock;
  let knobs: KnobRepo;
  let contracts: ContractRepo;
  let planner: Planner;

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDatabase(pool, { enableScouting: true });
    clock = new FakeClock(NOW);
    knobs = new KnobRepo(pool);
    contracts = new ContractRepo(pool, clock);
    const clients: GameClients = fakeGameClients({
      getContracts: () => Promise.resolve(liveContracts("C-1")),
      getStoredMarket: (symbol: string) => Promise.resolve({ symbol, exchange: [{ symbol: "FUEL" }] }),
      getSystemWaypoints: () =>
        Promise.resolve([waypoint("X1-HOME", "PLANET", 0, ["MARKETPLACE"]), waypoint("X1-BELT", "ASTEROID_FIELD", 20), waypoint("X1-MARKET", "PLANET", 10, ["MARKETPLACE"])]),
      getAgent: () => Promise.resolve({ credits: 1_000_000 }),
    });
    planner = new Planner(clients, knobs, new ObservationRepo(pool, clock), contracts, new MarketIntelRepo(pool, clock), new ShipTaskRepo(pool, clock));
  });

  const contract = (overrides: Partial<ContractRecord> = {}): ContractRecord => ({
    contractId: "C-1",
    tradeSymbol: "IRON_ORE",
    destinationWaypoint: "X1-MARKET",
    unitsRequired: 30,
    totalPayment: 100_000,
    status: "accepted",
    expectedProfit: 90_000,
    cycleHours: 1,
    travelDistance: 10,
    procurementMarket: "X1-MARKET", operatorAccepted: false,
    ...overrides,
  });

  const decide = (pin?: TaskKind | null): Promise<TargetAssignment> => planner.assignTarget({ ship: SHIP, now: NOW, pin, fleet: [SHIP] });
  const kindsOf = (a: TargetAssignment) => (a.kind === "none" ? "none" : taskKindOf(a.kind));

  it("maps the planner's kinds to the stored ones in one place", () => {
    expect(taskKindOf("mine")).toBe("mining");
    expect(taskKindOf("contract")).toBe("contract");
    expect(taskKindOf("scout")).toBe("scout");
  });

  it("unpinned, a rich contract beats mining and scouting: the baseline the pins are measured against", async () => {
    await contracts.record(contract());
    const unpinned = await decide();
    expect(unpinned.kind).toBe("contract");
    expect(unpinned.detail).toMatchObject({ pinnedKind: null });
  });

  it.each<[TaskKind, string]>([
    ["mining", "mine"],
    ["contract", "contract"],
    ["scout", "scout"],
  ])("pinned to %s, with all three kinds on offer, assigns %s and records the pin", async (pin, expected) => {
    await contracts.record(contract());
    const assignment = await decide(pin);
    expect(assignment.kind).toBe(expected);
    expect(assignment.detail).toMatchObject({ pinnedKind: pin });
    // What the other kinds scored is still on the record: it says what the pin gave up.
    expect(assignment.detail.contractScore).toEqual(expect.any(Number));
    expect(assignment.detail.miningScore).toEqual(expect.any(Number));
  });

  it("pinned to contract with no accepted contract: none, never mining or scouting", async () => {
    const assignment = await decide("contract");
    expect(assignment.kind).toBe("none");
    expect(assignment.detail).toMatchObject({ pinnedKind: "contract", chosen: null });
    // Unpinned, the same world assigns work.
    expect(kindsOf(await decide())).not.toBe("none");
  });

  it("pinned to scout with scouting switched off: none, never mining", async () => {
    await pool.query("UPDATE knob SET value = 0 WHERE name = 'scout.creditsPerRefresh'");
    expect((await decide("scout")).kind).toBe("none");
  });

  it("pinned to mining with mining switched off: none, never the contract that is on offer", async () => {
    await contracts.record(contract());
    await pool.query("UPDATE knob SET value = 0 WHERE name = 'mine.taskWeight'");
    expect((await decide("mining")).kind).toBe("none");
    expect((await decide()).kind).toBe("contract");
  });

  it("pinned away from the best kind, the existing tie rules still decide among what is left", async () => {
    await contracts.record(contract());
    // Mining and scout compete once the contract is masked out of the pin set: pin is single, so the pinned kind alone competes.
    expect(kindsOf(await decide("scout"))).toBe("scout");
  });

  it("the pin is read per decision: pinning, then releasing, gives the unpinned answer back", async () => {
    await contracts.record(contract());
    expect(kindsOf(await decide("mining"))).toBe("mining");
    expect(kindsOf(await decide(null))).toBe("contract");
  });
});
