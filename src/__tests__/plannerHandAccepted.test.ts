import type { Pool } from "pg";
import { ContractRepo, type ContractRecord } from "../contractRepo";
import { createPool, migrate } from "../db";
import type { GameClients, ShipSnapshot, WaypointSummary } from "../gameClients";
import { KnobRepo } from "../knobs";
import { MarketIntelRepo } from "../marketIntelRepo";
import { ObservationRepo } from "../observations";
import { Planner, type TargetAssignment } from "../planner";
import type { TaskKind } from "../shipTaskRepo";
import { FakeClock } from "../testSupport/fakeClock";
import { fakeGameClients } from "../testSupport/fakeGameClients";
import { databaseUrl } from "../testSupport/databaseUrl";
import { liveContracts } from "../testSupport/liveContracts";
import { resetDatabase } from "../testSupport/resetDatabase";
import { ShipTaskRepo } from "../shipTaskRepo";

// meta#193: a contract an operator accepted by hand is viable whatever its score and beats mining and scouting.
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

describe("planner with a hand-accepted contract (meta#193)", () => {
  let pool: Pool;
  let clock: FakeClock;
  let contracts: ContractRepo;
  let planner: Planner;
  let credits: number;
  let calls: string[];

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
    contracts = new ContractRepo(pool, clock);
    credits = 1_000_000;
    calls = [];
    const clients: GameClients = fakeGameClients({
      getContracts: () => Promise.resolve(liveContracts("C-1", "C-AUTO", "C-HAND", "C-A", "C-B", "C-C")),
      getStoredMarket: (symbol: string) => Promise.resolve({ symbol, exchange: [{ symbol: "FUEL" }] }),
      getSystemWaypoints: () => {
        calls.push("getSystemWaypoints");
        return Promise.resolve([waypoint("X1-HOME", "PLANET", 0, ["MARKETPLACE"]), waypoint("X1-BELT", "ASTEROID_FIELD", 20), waypoint("X1-MARKET", "PLANET", 10, ["MARKETPLACE"])]);
      },
      getAgent: () => {
        calls.push("getAgent");
        return Promise.resolve({ credits });
      },
    });
    planner = new Planner(clients, new KnobRepo(pool), new ObservationRepo(pool, clock), contracts, new MarketIntelRepo(pool, clock), new ShipTaskRepo(pool, clock));
  });

  const contract = (overrides: Partial<ContractRecord> = {}): ContractRecord => ({
    contractId: "C-1",
    tradeSymbol: "IRON_ORE",
    destinationWaypoint: "X1-MARKET",
    unitsRequired: 30,
    totalPayment: 100_000,
    status: "accepted",
    expectedProfit: -500, // below the default threshold of 0: the autopilot would have declined it
    cycleHours: 1,
    travelDistance: 10,
    procurementMarket: "X1-MARKET",
    operatorAccepted: true,
    ...overrides,
  });
  const decide = (pin?: TaskKind | null): Promise<TargetAssignment> => planner.assignTarget({ ship: SHIP, now: NOW, pin, fleet: [SHIP] });
  const knob = (name: string, value: number) => pool.query("UPDATE knob SET value = $2 WHERE name = $1", [name, value]);

  it("assigns it whatever its score, over mining and scouting, and records that it was hand-accepted", async () => {
    await contracts.record(contract());
    const assignment = await decide();
    expect(assignment).toMatchObject({ kind: "contract", contract: { contractId: "C-1" } });
    expect(assignment.detail).toMatchObject({ operatorAccepted: true });
    expect(assignment.detail.contractScore).toBeLessThan(0);
  });

  it("the same numbers without the flag are never assigned: the autopilot's own rule is unchanged", async () => {
    await contracts.record(contract({ operatorAccepted: false }));
    const assignment = await decide();
    expect(assignment.kind).not.toBe("contract");
    expect(assignment.detail).not.toHaveProperty("operatorAccepted");
  });

  it("an unflagged contract that scores well still wins as before and is not marked", async () => {
    await contracts.record(contract({ operatorAccepted: false, expectedProfit: 90_000 }));
    const assignment = await decide();
    expect(assignment.kind).toBe("contract");
    expect(assignment.detail).not.toHaveProperty("operatorAccepted");
  });

  it("a hand-accepted contract beats an unflagged one with a higher score", async () => {
    await contracts.record(contract({ contractId: "C-AUTO", operatorAccepted: false, expectedProfit: 90_000 }));
    await contracts.record(contract({ contractId: "C-HAND" }));
    expect(await decide()).toMatchObject({ kind: "contract", contract: { contractId: "C-HAND" } });
  });

  it("several hand-accepted: the highest expected profit, then the contract id", async () => {
    await contracts.record(contract({ contractId: "C-A", expectedProfit: -900 }));
    await contracts.record(contract({ contractId: "C-B", expectedProfit: -100 }));
    await contracts.record(contract({ contractId: "C-C", expectedProfit: -100 }));
    expect(await decide()).toMatchObject({ contract: { contractId: "C-B" } });
  });

  it("the reserve floor still holds: it waits, and mining or scouting is chosen", async () => {
    await contracts.record(contract());
    credits = 10_000; // cost = payment - profit = 100,500: above what is spendable
    const assignment = await decide();
    expect(assignment.kind).not.toBe("contract");
  });

  it("contract.taskWeight 0 switches it off: the override applies only while the weight is above 0", async () => {
    await contracts.record(contract());
    await knob("contract.taskWeight", 0);
    expect((await decide()).kind).not.toBe("contract");
  });

  it("an unworkable one (no procurement market) is never assigned", async () => {
    await contracts.record(contract({ procurementMarket: null, expectedProfit: -Infinity }));
    expect((await decide()).kind).not.toBe("contract");
  });

  it.each<[TaskKind, string]>([
    ["mining", "mine"],
    ["scout", "scout"],
  ])("a pin to %s still wins over it", async (pin, expected) => {
    await contracts.record(contract());
    expect((await decide(pin)).kind).toBe(expected);
  });

  it("a pin to contract assigns it", async () => {
    await contracts.record(contract());
    expect((await decide("contract")).kind).toBe("contract");
  });

  it("the flag survives take and back: a released contract is hand-accepted and wins again", async () => {
    await contracts.record(contract({ status: "assigned" }));
    await contracts.release("C-1", 10);
    const row = await contracts.get("C-1");
    expect(row).toMatchObject({ status: "accepted", operatorAccepted: true, unitsRequired: 20 });
    expect((await decide()).kind).toBe("contract");
  });

  describe("evaluateShip stays consistent with assignTarget", () => {
    const evaluate = async () => {
      const context = await planner.loadContext("X1", []);
      return planner.evaluateShip({ ship: SHIP, task: null, taskContract: null, context, accepted: await contracts.listAccepted(), marketIntel: [], claimedMarkets: new Set(), now: NOW });
    };

    it("puts the forced contract first at 0% with its real, negative credits per hour, the others measured against the best positive score", async () => {
      await contracts.record(contract());
      const { options } = await evaluate();
      expect(options[0]).toMatchObject({ kind: "contract", target: "C-1", differencePercent: 0 });
      expect(options[0].creditsPerHour).toBeLessThan(0);
      expect(options.length).toBeGreaterThan(1);
      for (const o of options.slice(1)) {
        expect(Number.isFinite(o.differencePercent)).toBe(true);
        expect(o.differencePercent).toBeGreaterThanOrEqual(0);
        expect(Number.isFinite(o.creditsPerHour)).toBe(true);
      }
      expect(options.slice(1).some((o) => o.differencePercent === 0)).toBe(true); // the best of the others is the yardstick
    });

    it("agrees with the assignment, pinned and unpinned", async () => {
      await contracts.record(contract());
      const { options } = await evaluate();
      expect((await decide()).kind).toBe("contract");
      expect(options[0].kind).toBe("contract");
      // A pin to mining: the planner gives mining; the evaluation still reports what each kind is worth, nothing non-finite.
      expect((await decide("mining")).kind).toBe("mine");
      expect(JSON.stringify(options)).not.toMatch(/null|NaN|Infinity/);
    });

    it("a hand-accepted contract with a positive score that tops the others leaves them at a non-negative percentage", async () => {
      await contracts.record(contract({ expectedProfit: 90_000 }));
      const { options } = await evaluate();
      expect(options[0]).toMatchObject({ kind: "contract", differencePercent: 0 });
      expect(options.slice(1).every((o) => o.differencePercent >= 0)).toBe(true);
    });

    it("alone (nothing else viable) it divides by nothing", async () => {
      await contracts.record(contract());
      await knob("mine.taskWeight", 0);
      await knob("scout.creditsPerRefresh", 0);
      const { options } = await evaluate();
      expect(options).toEqual([expect.objectContaining({ kind: "contract", differencePercent: 0 })]);
    });
  });
});
