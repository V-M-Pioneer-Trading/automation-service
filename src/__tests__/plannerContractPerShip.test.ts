import type { Pool } from "pg";
import { ContractRepo, type ContractRecord } from "../contractRepo";
import { createPool, migrate } from "../db";
import type { GameClients, ShipSnapshot, WaypointSummary } from "../gameClients";
import { KnobRepo } from "../knobs";
import { MarketIntelRepo } from "../marketIntelRepo";
import { ObservationRepo } from "../observations";
import { Planner } from "../planner";
import { FakeClock } from "../testSupport/fakeClock";
import { fakeGameClients } from "../testSupport/fakeGameClients";
import { databaseUrl } from "../testSupport/databaseUrl";
import { resetDatabase } from "../testSupport/resetDatabase";

// meta#321: a contract is scored from each ship's own position, not from the route of the ship that discovered it.
const NOW = new Date("2026-01-01T00:00:00Z");

const waypoint = (symbol: string, type: string, x: number, traits: string[] = []): WaypointSummary => ({
  symbol,
  type,
  x,
  y: 0,
  traits: traits.map((t) => ({ symbol: t })),
});

const shipAt = (symbol: string, at: string, fuel = 100): ShipSnapshot => ({
  symbol,
  nav: { systemSymbol: "X1", waypointSymbol: at, status: "DOCKED", route: { arrival: NOW.toISOString() } },
  cooldown: { expiration: null },
  fuel: { current: fuel, capacity: 100 },
  cargo: { units: 0, capacity: 10, inventory: [] },
});
const NEAR = shipAt("NEAR", "X1-HOME");
const FAR = shipAt("FAR", "X1-FAR");

describe("contracts scored per ship (meta#321)", () => {
  let pool: Pool;
  let contracts: ContractRepo;
  let planner: Planner;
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
    contracts = new ContractRepo(pool, new FakeClock(NOW));
    calls = [];
    const clients: GameClients = fakeGameClients({
      getSystemWaypoints: () => {
        calls.push("getSystemWaypoints");
        return Promise.resolve([
          waypoint("X1-HOME", "PLANET", 0, ["MARKETPLACE"]),
          waypoint("X1-BELT", "ASTEROID_FIELD", 20),
          waypoint("X1-MARKET", "PLANET", 10, ["MARKETPLACE"]),
          waypoint("X1-FAR", "PLANET", 60, ["MARKETPLACE"]),
        ]);
      },
      getAgent: () => {
        calls.push("getAgent");
        return Promise.resolve({ credits: 1_000_000 });
      },
    });
    planner = new Planner(clients, new KnobRepo(pool), new ObservationRepo(pool, new FakeClock(NOW)), contracts, new MarketIntelRepo(pool, new FakeClock(NOW)));
  });

  // Discovered from X1-HOME: 10 to the market, 0 on to the delivery point (the same waypoint). Fuel prior is 5 credits per unit.
  const contract = (overrides: Partial<ContractRecord> = {}): ContractRecord => ({
    contractId: "C-1",
    tradeSymbol: "IRON_ORE",
    destinationWaypoint: "X1-MARKET",
    unitsRequired: 30,
    totalPayment: 100_000,
    status: "accepted",
    expectedProfit: 100,
    cycleHours: 1,
    travelDistance: 10,
    procurementMarket: "X1-MARKET",
    operatorAccepted: false,
    ...overrides,
  });
  const knob = (name: string, value: number) => pool.query("UPDATE knob SET value = $2 WHERE name = $1", [name, value]);
  const evaluate = async (ship: ShipSnapshot) => {
    const context = await planner.loadContext("X1");
    return planner.evaluateShip({ ship, task: null, taskContract: null, context, accepted: await contracts.listAccepted(), marketIntel: [], now: NOW });
  };
  const contractOption = async (ship: ShipSnapshot) => (await evaluate(ship)).options.find((o) => o.kind === "contract");

  it("the near ship takes the contract; the far ship's contract score falls below its own mining score, so it does not", async () => {
    await contracts.record(contract());
    await knob("mine.taskWeight", 0); // with mining off, "below mining" is "not positive"
    await knob("scout.creditsPerRefresh", 0);
    expect(await planner.assignTarget({ ship: NEAR, now: NOW })).toMatchObject({ kind: "contract", contract: { contractId: "C-1" } });
    // 50 units to the market instead of 10: 40 * 5 = 200 credits of fuel more than the frozen 100 of profit allows.
    expect((await planner.assignTarget({ ship: FAR, now: NOW })).kind).not.toBe("contract");
  });

  it("evaluateShip: the contract option's credits per hour differs per ship", async () => {
    await contracts.record(contract({ expectedProfit: 90_000 }));
    const near = await contractOption(NEAR);
    const far = await contractOption(FAR);
    expect(near?.creditsPerHour).toBeGreaterThan(far?.creditsPerHour ?? Infinity);
  });
});
