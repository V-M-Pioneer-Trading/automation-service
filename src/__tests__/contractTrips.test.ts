import type { Pool } from "pg";
import { discoverAndEvaluateContracts } from "../contractDiscovery";
import { ContractRepo, type ContractRecord } from "../contractRepo";
import { createPool, migrate } from "../db";
import { EventLog } from "../eventLog";
import type { Contract, ShipSnapshot, WaypointSummary } from "../gameClients";
import { KnobRepo } from "../knobs";
import { MarketIntelRepo } from "../marketIntelRepo";
import { ObservationRepo } from "../observations";
import { Planner } from "../planner";
import { ShipTaskRepo } from "../shipTaskRepo";
import { databaseUrl } from "../testSupport/databaseUrl";
import { liveContracts } from "../testSupport/liveContracts";
import { FakeClock } from "../testSupport/fakeClock";
import { fakeGameClients } from "../testSupport/fakeGameClients";
import { fuelAtFive, resetDatabase } from "../testSupport/resetDatabase";

/** meta#465: a contract is priced with every trip, and accepting keeps the reserve floor. */
const NOW = new Date("2026-01-01T00:00:00Z");

const waypoint = (symbol: string, x: number, market = false): WaypointSummary => ({
  symbol,
  type: "PLANET",
  x,
  y: 0,
  traits: market ? [{ symbol: "MARKETPLACE" }] : [],
});
// Ship to market 10, market to delivery point 30. The market sells FUEL and the good at 10 a unit.
const WAYPOINTS = [waypoint("X1-HOME", 0), waypoint("X1-MARKET", 10, true), waypoint("X1-DEST", 40)];

const ship = (symbol: string, capacity: number, inventory: { symbol: string; units: number }[] = []): ShipSnapshot => ({
  symbol,
  nav: { systemSymbol: "X1", waypointSymbol: "X1-HOME", status: "DOCKED", route: { arrival: NOW.toISOString() } },
  cooldown: { expiration: null },
  fuel: { current: 100, capacity: 100 },
  cargo: { units: inventory.reduce((n, i) => n + i.units, 0), capacity, inventory },
});

const offer = (id: string, onAccepted: number, onFulfilled: number, overrides: Partial<Contract> = {}): Contract => ({
  id,
  factionSymbol: "COSMIC",
  type: "PROCUREMENT",
  terms: {
    deadline: "2026-06-01T00:00:00Z",
    payment: { onAccepted, onFulfilled },
    deliver: [{ tradeSymbol: "IRON_ORE", destinationSymbol: "X1-DEST", unitsRequired: 100, unitsFulfilled: 0 }],
  },
  accepted: false,
  fulfilled: false,
  expiration: "2026-07-01T00:00:00Z",
  deadlineToAccept: "2026-02-01T00:00:00Z",
  ...overrides,
});

// 100 units at 10, and fuel at 5 a unit of distance: one trip (40) costs 1,200, three trips (160) cost 1,800.
const record = (id: string, overrides: Partial<ContractRecord> = {}): ContractRecord => ({
  contractId: id,
  tradeSymbol: "IRON_ORE",
  destinationWaypoint: "X1-DEST",
  unitsRequired: 100,
  totalPayment: 100_000,
  status: "accepted",
  expectedProfit: 98_800,
  cycleHours: 1,
  travelDistance: 40,
  procurementMarket: "X1-MARKET",
  operatorAccepted: false,
  ...overrides,
});

describe("contract trips and the reserve floor at accept (meta#465)", () => {
  let pool: Pool;
  let contracts: ContractRepo;
  let planner: Planner;
  let floor: number;
  let credits: number;
  let offered: Contract[];
  let fleet: ShipSnapshot[];
  let accepted: string[];

  const storedMarket = (symbol: string) => ({
    symbol,
    exchange: [{ symbol: "FUEL" }],
    tradeGoods: [{ symbol: "IRON_ORE", sellPrice: 8, purchasePrice: 10 }],
  });

  const clients = fakeGameClients({
    getSystemWaypoints: () => Promise.resolve(WAYPOINTS),
    getStoredMarket: (symbol: string) => Promise.resolve(storedMarket(symbol)),
    getAgent: () => Promise.resolve({ credits }),
    getContracts: () => Promise.resolve(offered),
    getShips: () => Promise.resolve(fleet),
    acceptContract: (id: string) => {
      accepted.push(id);
      return Promise.resolve({} as never);
    },
  });

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDatabase(pool);
    await fuelAtFive(pool);
    const clock = new FakeClock(NOW);
    contracts = new ContractRepo(pool, clock);
    planner = new Planner(clients, new KnobRepo(pool), new ObservationRepo(pool, clock), contracts, new MarketIntelRepo(pool, clock), new ShipTaskRepo(pool, clock));
    floor = (await new KnobRepo(pool).getValues())["credit.reserveFloor"];
    credits = 1_000_000;
    offered = [];
    accepted = [];
    fleet = [ship("A", 100)];
  });

  const discover = (by: ShipSnapshot = fleet[0]) =>
    discoverAndEvaluateContracts({
      pool,
      clock: new FakeClock(NOW),
      contracts,
      events: new EventLog(pool, new FakeClock(NOW)),
      clients,
      planner,
      ship: by,
      now: NOW,
      isArmedLive: () => true,
    });

  const evaluated = async () =>
    (await pool.query<{ detail: Record<string, unknown> }>("SELECT detail FROM event_log WHERE type = 'contract_evaluated' ORDER BY id")).rows.map(
      (r) => r.detail
    );

  describe("pricing", () => {
    it("prices three trips for 100 units in a hold of 40: the approach and five market-delivery legs", async () => {
      const context = await planner.loadContext("X1", []);
      const markets = [storedMarket("X1-MARKET")];
      const evaluation = planner.evaluateContract({ contract: offer("C-1", 0, 5000), ship: ship("A", 40), context, markets });
      expect(evaluation.travelDistance).toBe(10 + 5 * 30);
      expect(evaluation.expectedProfit).toBe(5000 - 1000 - 160 * 5);
      expect(evaluation.detail).toMatchObject({ trips: 3 });
    });

    it("declines, without accepting, an offer that pays for one trip but not for three", async () => {
      offered = [offer("C-1", 0, 1500)];
      fleet = [ship("A", 40)];
      await discover();
      expect(accepted).toEqual([]);
      expect(await contracts.get("C-1")).toMatchObject({ status: "declined" });
    });
  });

  describe("score per ship", () => {
    beforeEach(() => {
      offered = liveContracts("C-1");
    });
    const score = async (by: ShipSnapshot) => {
      const context = await planner.loadContext("X1", []);
      return planner.assignTarget({ ship: by, now: NOW, fleet: [by] }).then((a) => ({ ...a.detail, context }));
    };

    it.each([
      ["a smaller hold", ship("B", 40)],
      ["a hold partly filled with other goods", ship("B", 100, [{ symbol: "ICE", units: 60 }])],
    ])("charges a ship with %s for its own trips", async (_name, by) => {
      await contracts.record(record("C-1"));
      // 120 more distance than the baseline from a hold of 100, at 5 credits each.
      expect(await score(by)).toMatchObject({ contractTravelDistance: 160, contractExpectedProfit: 98_200 });
    });

    it.each([
      ["the contract's own good aboard", ship("B", 100, [{ symbol: "IRON_ORE", units: 60 }])],
      ["a hold full of other goods, by its capacity", ship("B", 100, [{ symbol: "ICE", units: 100 }])],
    ])("charges one trip for a ship with %s", async (_name, by) => {
      await contracts.record(record("C-1"));
      expect(await score(by)).toMatchObject({ contractTravelDistance: 40 });
    });

    it("answers for a probe, which has no hold", async () => {
      await contracts.record(record("C-1"));
      const context = await planner.loadContext("X1", []);
      const probe = { ...ship("P", 0), fuel: { current: 0, capacity: 0 } };
      const task = await new ShipTaskRepo(pool, new FakeClock(NOW)).getOrCreate("P");
      const { current } = planner.evaluateShip({
        ship: probe,
        task: { ...task, taskKind: "contract", contractId: "C-1" },
        taskContract: record("C-1"),
        context,
        accepted: [],
        marketIntel: [],
        claimedMarkets: new Set(),
        now: NOW,
      });
      expect(current?.creditsPerHour).toEqual(expect.any(Number));
    });
  });

  describe("reserve floor at accept", () => {
    it("refuses, with the reason, a contract whose cost would take the credits below the floor", async () => {
      offered = [offer("C-1", 0, 5000)];
      credits = floor + 1199;
      await discover();
      expect(accepted).toEqual([]);
      expect(await contracts.get("C-1")).toMatchObject({ status: "declined" });
      expect(await evaluated()).toEqual([expect.objectContaining({ accepted: false, reason: "reserve-floor" })]);
    });

    it("accepts one that stays at the floor only thanks to the advance", async () => {
      offered = [offer("C-1", 500, 4500)];
      credits = floor + 700;
      await discover();
      expect(accepted).toEqual(["C-1"]);
    });

    it("accepts only the first of two offers that pass alone but not together", async () => {
      offered = [offer("C-1", 0, 5000), offer("C-2", 0, 5000)];
      credits = floor + 2000;
      await discover();
      expect(accepted).toEqual(["C-1"]);
    });

    it("counts the advance of a contract accepted earlier in the pass", async () => {
      offered = [offer("C-1", 1000, 4000), offer("C-2", 0, 5000)];
      credits = floor + 1400; // 1,400 + 1,000 - 1,200 leaves 1,200 for the second
      await discover();
      expect(accepted).toEqual(["C-1", "C-2"]);
    });

    const assignedRow = async () => {
      await contracts.record(record("C-0", { status: "assigned", totalPayment: 5000, expectedProfit: 4000 }));
      await new ShipTaskRepo(pool, new FakeClock(NOW)).getOrCreate("B");
      await pool.query(
        "UPDATE ship_task SET task_kind = 'contract', contract_id = 'C-0', phase = 'CONTRACT_TRAVEL_TO_MARKET' WHERE ship_symbol = 'B'"
      );
    };

    it("holds back what an assigned contract has yet to buy", async () => {
      await assignedRow(); // 1,000 to go
      fleet = [ship("A", 100), ship("B", 100)];
      offered = [offer("C-1", 0, 5000)];
      credits = floor + 2000;
      await discover();
      expect(accepted).toEqual([]);
    });

    it("holds back nothing for goods the copy already shows aboard, bought this very tick", async () => {
      await assignedRow();
      fleet = [ship("A", 100), ship("B", 100, [{ symbol: "IRON_ORE", units: 100 }])];
      offered = [offer("C-1", 0, 5000)];
      credits = floor + 1200;
      await discover();
      expect(accepted).toEqual(["C-1"]);
    });

    describe("an accepted contract nobody works yet", () => {
      const old = (overrides: Partial<Contract> = {}) => offer("C-0", 0, 5000, { accepted: true, ...overrides });
      const run = async (listed: Contract[]) => {
        await contracts.record(record("C-0", { totalPayment: 5000, expectedProfit: 4000 })); // 1,000 to spend
        offered = [...listed, offer("C-1", 0, 5000)];
        credits = floor + 2000;
        await discover();
        return accepted;
      };

      it("is held back while the game lists it unfulfilled and inside its deadline", async () => {
        expect(await run([old()])).toEqual([]);
      });

      it("is held back although the copy does not show it accepted yet", async () => {
        expect(await run([old({ accepted: false })])).toEqual([]);
      });

      it("reserves nothing when the game no longer lists it", async () => {
        expect(await run([])).toEqual(["C-1"]);
      });

      it("reserves nothing past its deadline", async () => {
        const listed = old();
        listed.terms.deadline = "2025-12-31T00:00:00Z";
        expect(await run([listed])).toEqual(["C-1"]);
      });
    });
  });
});
