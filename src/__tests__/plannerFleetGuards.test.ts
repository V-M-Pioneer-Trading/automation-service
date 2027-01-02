import type { Pool } from "pg";
import { AutopilotState } from "../autopilotState";
import { listContractDecisions } from "../contractDecisions";
import { ContractRepo, type ContractRecord } from "../contractRepo";
import { startContractTask } from "../contractTask";
import { createPool, migrate } from "../db";
import type { ShipSnapshot, WaypointSummary } from "../gameClients";
import { KnobRepo } from "../knobs";
import { MarketIntelRepo } from "../marketIntelRepo";
import { ObservationRepo } from "../observations";
import { Planner, contextOf } from "../planner";
import { fuelAwareRoute } from "../routeCost";
import { ShipTaskRepo, type ContractPhase, type TaskKind } from "../shipTaskRepo";
import { FakeClock } from "../testSupport/fakeClock";
import { fakeGameClients, type FakeClients } from "../testSupport/fakeGameClients";
import { databaseUrl } from "../testSupport/databaseUrl";
import { liveContracts } from "../testSupport/liveContracts";
import { resetDatabase } from "../testSupport/resetDatabase";

// meta#198: the planner guards a fleet of unlike ships needs: the capability mask (R1) and fuel-free ships (R2).
const NOW = new Date("2026-01-01T00:00:00Z");

const waypoint = (symbol: string, type: string, x: number, traits: string[] = []): WaypointSummary => ({
  symbol,
  type,
  x,
  y: 0,
  traits: traits.map((t) => ({ symbol: t })),
});

const WAYPOINTS = [
  waypoint("X1-HOME", "PLANET", 0),
  waypoint("X1-BELT", "ASTEROID_FIELD", 20),
  waypoint("X1-MARKET", "PLANET", 10, ["MARKETPLACE"]),
];

/** A real SpaceTraders probe: no tank, no mounts, no hold. */
const PROBE: ShipSnapshot = {
  symbol: "PROBE-1",
  nav: { systemSymbol: "X1", waypointSymbol: "X1-HOME", status: "DOCKED", route: { arrival: NOW.toISOString() } },
  cooldown: { expiration: null },
  fuel: { current: 0, capacity: 0 },
  cargo: { units: 0, capacity: 0, inventory: [] },
  mounts: [],
};

const MINER: ShipSnapshot = {
  symbol: "MINER-1",
  nav: { systemSymbol: "X1", waypointSymbol: "X1-HOME", status: "DOCKED", route: { arrival: NOW.toISOString() } },
  cooldown: { expiration: null },
  fuel: { current: 100, capacity: 100 },
  cargo: { units: 0, capacity: 10, inventory: [] },
  mounts: [{ symbol: "MOUNT_MINING_LASER_I" }, { symbol: "MOUNT_SURVEYOR_I" }],
};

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
  procurementMarket: "X1-MARKET",
  operatorAccepted: false,
  ...overrides,
});

describe("planner guards for a many-ship fleet (meta#198)", () => {
  let pool: Pool;
  let clock: FakeClock;
  let contracts: ContractRepo;
  let planner: Planner;
  let credits: number;
  let copyShips: ShipSnapshot[];
  let clients: FakeClients;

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
    copyShips = [];
    clients = fakeGameClients({
      getShips: () => Promise.resolve(copyShips),
      getStoredMarket: (symbol: string) => Promise.resolve({ symbol, exchange: [{ symbol: "FUEL" }] }),
      getStoredMarkets: () => Promise.resolve(["X1-MARKET"].map((symbol) => ({ symbol, exchange: [{ symbol: "FUEL" }] }))),
      getSystemWaypoints: () => Promise.resolve(WAYPOINTS),
      getAgent: () => Promise.resolve({ credits }),
      getContracts: () => Promise.resolve(liveContracts(contract().contractId, "C-A", "C-B")),
    });
    planner = new Planner(clients, new KnobRepo(pool), new ObservationRepo(pool, clock), contracts, new MarketIntelRepo(pool, clock), new ShipTaskRepo(pool, clock));
  });

  const decide = (ship: ShipSnapshot, pin: TaskKind | null = null) => planner.assignTarget({ ship, now: NOW, pin, fleet: [ship] });

  describe("R1 capability mask", () => {
    it("a probe is given a scout target beyond its own waypoint, never mining or a contract", async () => {
      await contracts.record(contract());
      const assignment = await decide(PROBE);
      expect(assignment.kind).toBe("scout");
      if (assignment.kind !== "scout") throw new Error("unreachable");
      expect(assignment.scoutWaypoint).toBe("X1-MARKET");
      expect(assignment.scoutWaypoint).not.toBe(PROBE.nav.waypointSymbol);
    });

    it("the same world gives a capable ship the contract: the mask, not the world, kept the probe off it", async () => {
      await contracts.record(contract());
      expect((await decide(MINER)).kind).toBe("contract");
    });

    it.each<TaskKind>(["mining", "contract"])("a probe pinned to %s gets none, never another kind", async (pin) => {
      await contracts.record(contract());
      const assignment = await decide(PROBE, pin);
      expect(assignment.kind).toBe("none");
      expect(assignment.detail).toMatchObject({ pinnedKind: pin, chosen: null });
    });

    it("a ship whose mounts the copy does not carry stays capable (unknown is capable)", async () => {
      await pool.query("UPDATE knob SET value = 0 WHERE name = 'scout.creditsPerRefresh'");
      const unknown: ShipSnapshot = { ...MINER, mounts: undefined };
      expect((await decide(unknown)).kind).toBe("mine");
    });

    it("evaluateShip agrees with assignTarget: the probe's options carry no mining and no contract", async () => {
      await contracts.record(contract());
      const shared = await planner.loadShared([PROBE]);
      const context = contextOf("X1", { waypoints: WAYPOINTS, refuelPoints: new Set(), unreadMarkets: new Set(), rows: new Map(), sites: new Map([["X1-BELT", "unknown" as const]]) }, shared);
      const { options } = planner.evaluateShip({
        ship: PROBE,
        task: null,
        taskContract: null,
        context,
        accepted: await contracts.listAccepted(),
        marketIntel: [],
        claimedMarkets: new Set(), now: NOW,
      });
      expect(options.map((o) => o.kind)).toEqual(["scout"]);
    });
  });

  describe("R2 fuel-free ship", () => {
    it("a tank of capacity 0 has no range limit and burns no fuel", () => {
      const routeWaypoints = [
        { symbol: "A", x: 0, y: 0, hasFuelStation: false },
        { symbol: "B", x: 500, y: 0, hasFuelStation: false },
      ];
      expect(fuelAwareRoute(routeWaypoints, "A", "B", 0, 0)).toEqual({ distance: 500, fuelUsed: 0, fuelLeft: 0, hops: [{ symbol: "B", fuel: 0 }] });
      // A fuelled ship still pays by distance and is still bound by its tank.
      expect(fuelAwareRoute(routeWaypoints, "A", "B", 600, 600)).toEqual({ distance: 500, fuelUsed: 500, fuelLeft: 100, hops: [{ symbol: "B", fuel: 500 }] });
      expect(fuelAwareRoute(routeWaypoints, "A", "B", 100, 100)).toBeNull();
    });

    it("the probe's scout target carries no fuel cost against the reserve floor", async () => {
      // Floor just above what the probe holds: any fuel estimate would breach it, so a scout target means no fuel was charged.
      await pool.query("UPDATE knob SET value = 1000000 WHERE name = 'credit.reserveFloor'");
      expect((await decide(PROBE)).kind).toBe("scout");
      expect((await decide({ ...MINER, mounts: [] })).kind).toBe("none");
    });
  });

  describe("R5 reserve floor across ships", () => {
    // Ship WORKER works contract C-A (floor estimate 150,000 over 30 units); ship MINER is idle and could take C-B
    // (estimate 40,000). Floor 20,000; mining and scouting off, so a contract or nothing.
    const C_A = contract({ contractId: "C-A", totalPayment: 200_000, expectedProfit: 50_000 });
    const C_B = contract({ contractId: "C-B", totalPayment: 100_000, expectedProfit: 60_000 });
    /** WORKER's snapshot, holding `held` units of C-A's good (IRON_ORE) and some of another. */
    const worker = (held = 0): ShipSnapshot => ({
      ...MINER,
      symbol: "WORKER-1",
      cargo: { units: held + 5, capacity: 40, inventory: [{ symbol: "IRON_ORE", units: held }, { symbol: "COPPER_ORE", units: 5 }] },
    });
    const WORKER = worker().symbol;

    beforeEach(async () => {
      await pool.query("UPDATE knob SET value = 20000 WHERE name = 'credit.reserveFloor'");
      await pool.query("UPDATE knob SET value = 0 WHERE name IN ('mine.taskWeight', 'scout.creditsPerRefresh')");
      await contracts.record(C_B);
    });

    /** WORKER at `phase` of C-A, having delivered `unitsDelivered`. */
    const working = async (phase: ContractPhase, unitsDelivered = 0) => {
      const tasks = new ShipTaskRepo(pool, clock);
      await contracts.record(C_A);
      const claimed = await contracts.claim(C_A.contractId);
      if (claimed === null) throw new Error("claim failed");
      await tasks.save({ ...startContractTask(await tasks.getOrCreate(WORKER), claimed), phase, unitsDelivered });
    };
    const decideInFleet = (fleet: readonly ShipSnapshot[] = [worker(), MINER]) => planner.assignTarget({ ship: MINER, now: NOW, fleet });

    it("with no contract in flight the balance covers C-B: the baseline", async () => {
      credits = 200_000;
      expect(await decideInFleet()).toMatchObject({ kind: "contract", contract: { contractId: "C-B" } });
    });

    it.each<ContractPhase>(["CONTRACT_TRAVEL_TO_MARKET", "CONTRACT_PURCHASE", "CONTRACT_TRAVEL_TO_DESTINATION", "CONTRACT_DELIVER"])(
      "C-A at %s still has to buy: the second ship is not given C-B on credits that cover only one",
      async (phase) => {
        await working(phase);
        credits = 200_000; // 200,000 - 150,000 committed - 40,000 < 20,000
        const assignment = await decideInFleet();
        expect(assignment.kind).toBe("none");
        expect(assignment.detail).toMatchObject({ currentCredits: 200_000, committedCredits: 150_000 });
      }
    );

    it.each<ContractPhase>(["CONTRACT_TRAVEL_TO_DESTINATION", "CONTRACT_DELIVER"])(
      "after C-A's purchase (balance lowered, all 30 units held in the snapshot's cargo, %s) the reservation is gone",
      async (phase) => {
        await working(phase);
        credits = 100_000; // the goods cost less than the estimate, which also counts travel
        const assignment = await decideInFleet([worker(30), MINER]);
        expect(assignment).toMatchObject({ kind: "contract", contract: { contractId: "C-B" } });
        expect(assignment.detail).toMatchObject({ miningDetail: { committedCredits: 0 } }); // a contract decision nests the scoring block
      }
    );

    it("goods held beyond what is owed reserve nothing below zero", async () => {
      await working("CONTRACT_DELIVER", 20); // owes 10, holds 25
      credits = 100_000;
      expect((await decideInFleet([worker(25), MINER])).detail).toMatchObject({ miningDetail: { committedCredits: 0 } });
    });

    it.each<ContractPhase>(["CONTRACT_TRAVEL_TO_DESTINATION", "CONTRACT_DELIVER"])(
      "a multi-trip contract at trip 1's %s still reserves the units not yet bought",
      async (phase) => {
        await working(phase); // the hold took 12 of 30: 18 still to buy, 90,000
        credits = 140_000; // 140,000 - 90,000 - 40,000 < 20,000
        const assignment = await decideInFleet([worker(12), MINER]);
        expect(assignment.kind).toBe("none");
        expect(assignment.detail).toMatchObject({ committedCredits: 90_000 });
      }
    );

    it("a later trip reserves only the share still to buy", async () => {
      await working("CONTRACT_TRAVEL_TO_MARKET", 20); // 10 of 30 left: 50,000
      credits = 200_000; // 200,000 - 50,000 - 40,000 >= 20,000
      const assignment = await decideInFleet();
      expect(assignment).toMatchObject({ kind: "contract", contract: { contractId: "C-B" } });
      expect(assignment.detail).toMatchObject({ miningDetail: { committedCredits: 50_000 } }); // a contract decision nests the scoring block
    });

    it("a row of a ship missing from the fleet reserves nothing", async () => {
      await working("CONTRACT_PURCHASE");
      credits = 200_000;
      expect((await decideInFleet([MINER])).kind).toBe("contract");
    });

    it("evaluation and the Contracts read judge the floor on the same credits as the planner", async () => {
      await working("CONTRACT_PURCHASE");
      credits = 200_000;
      const context = contextOf("X1", { waypoints: WAYPOINTS, refuelPoints: new Set(), unreadMarkets: new Set(), rows: new Map(), sites: new Map() }, await planner.loadShared([worker(), MINER]));
      const { options } = planner.evaluateShip({ ship: MINER, task: null, taskContract: null, context, accepted: await contracts.listAccepted(), marketIntel: [], claimedMarkets: new Set(), now: NOW });
      expect(options.map((o) => o.kind)).not.toContain("contract");

      copyShips = [worker(), MINER]; // the Contracts read takes its ship's snapshot from the copy
      const state = new AutopilotState();
      state.arm("live");
      const decisions = await listContractDecisions({ pool, clock, clients, knobs: new KnobRepo(pool), state, tasks: new ShipTaskRepo(pool, clock), planner });
      expect(decisions.find((d) => d.contractId === "C-B")?.waiting).toBe("reserve-floor");
      credits = 300_000;
      const later = await listContractDecisions({ pool, clock, clients, knobs: new KnobRepo(pool), state, tasks: new ShipTaskRepo(pool, clock), planner });
      expect(later.find((d) => d.contractId === "C-B")?.waiting).toBeNull();
    });

    it("the Contracts read counts the goods its ship's copy snapshot holds, and a ship missing from the copy reserves nothing", async () => {
      await working("CONTRACT_DELIVER"); // the hold took all 30
      credits = 100_000;
      const state = new AutopilotState();
      state.arm("live");
      const read = () => listContractDecisions({ pool, clock, clients, knobs: new KnobRepo(pool), state, tasks: new ShipTaskRepo(pool, clock), planner });
      copyShips = [worker(30)];
      expect((await read()).find((d) => d.contractId === "C-B")?.waiting).toBeNull();
      copyShips = [worker(0)];
      expect((await read()).find((d) => d.contractId === "C-B")?.waiting).toBe("reserve-floor");
      copyShips = [{ ...worker(0), symbol: "OTHER-9" }]; // the worker gone from the copy: its row reserves nothing
      expect((await read()).find((d) => d.contractId === "C-B")?.waiting).toBeNull();
    });
  });
});
