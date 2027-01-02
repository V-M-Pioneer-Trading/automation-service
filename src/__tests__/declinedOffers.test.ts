import type { Pool } from "pg";
import { discoverAndEvaluateContracts } from "../contractDiscovery";
import { ContractRepo, type ContractRecord } from "../contractRepo";
import { createPool, migrate } from "../db";
import { EventLog } from "../eventLog";
import { UpstreamCallError, type Contract, type MarketData, type ShipSnapshot, type WaypointSummary } from "../gameClients";
import { KnobRepo, syncKnobDefinitions } from "../knobs";
import { MarketIntelRepo } from "../marketIntelRepo";
import { ObservationRepo } from "../observations";
import { Planner } from "../planner";
import { ShipTaskRepo } from "../shipTaskRepo";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { fakeGameClients } from "../testSupport/fakeGameClients";
import { resetDatabase } from "../testSupport/resetDatabase";

/** meta#463: a declined offer that is still open is judged again on fresh stored prices. */
const NOW = new Date("2026-01-01T00:00:00Z");
const READ_1 = "2025-12-31T10:00:00Z";
const READ_2 = "2025-12-31T11:00:00Z";

const waypoint = (symbol: string, x: number, market = false): WaypointSummary => ({
  symbol,
  type: "PLANET",
  x,
  y: 0,
  traits: market ? [{ symbol: "MARKETPLACE" }] : [],
});
const WAYPOINTS = [waypoint("X1-HOME", 0), waypoint("X1-MARKET", 10, true), waypoint("X1-OTHER", 20, true), waypoint("X1-DEST", 40)];

const SHIP: ShipSnapshot = {
  symbol: "A",
  nav: { systemSymbol: "X1", waypointSymbol: "X1-HOME", status: "DOCKED", route: { arrival: NOW.toISOString() } },
  cooldown: { expiration: null },
  fuel: { current: 100, capacity: 100 },
  cargo: { units: 0, capacity: 100, inventory: [] },
};

const offer = (overrides: Partial<Contract> = {}): Contract => ({
  id: "C-1",
  factionSymbol: "COSMIC",
  type: "PROCUREMENT",
  terms: {
    deadline: "2026-06-01T00:00:00Z",
    payment: { onAccepted: 1000, onFulfilled: 4000 },
    deliver: [{ tradeSymbol: "IRON_ORE", destinationSymbol: "X1-DEST", unitsRequired: 100, unitsFulfilled: 0 }],
  },
  accepted: false,
  fulfilled: false,
  expiration: "2026-07-01T00:00:00Z",
  deadlineToAccept: "2026-02-01T00:00:00Z",
  ...overrides,
});

describe("declined offers judged again (meta#463)", () => {
  let pool: Pool;
  let clock: FakeClock;
  let contracts: ContractRepo;
  let planner: Planner;
  let offered: Contract[];
  let price: number;
  let readAt: string;
  let credits: number;
  let accepted: string[];
  let refuses: boolean;
  let armed: boolean;

  const market = (): MarketData => ({
    symbol: "X1-MARKET",
    readAt,
    exchange: [{ symbol: "FUEL" }],
    tradeGoods: [{ symbol: "IRON_ORE", sellPrice: 1, purchasePrice: price }],
  });

  // getFreshMarket is not stubbed, so a live read fails the test; X1-OTHER is never stored.
  const clients = fakeGameClients({
    getSystemWaypoints: () => Promise.resolve(WAYPOINTS),
    getStoredMarkets: () => Promise.resolve([market()]),
    getAgent: () => Promise.resolve({ credits }),
    getContracts: () => Promise.resolve(offered),
    getShips: () => Promise.resolve([SHIP]),
    getCopyStatus: () => Promise.resolve({ lastReconciledAt: null, reconciling: false, startedAt: NOW.toISOString(), latestDifferenceId: 0 }),
    acceptContract: (id: string) => {
      accepted.push(id);
      if (refuses) return Promise.reject(new UpstreamCallError("refused", "rejected"));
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
    clock = new FakeClock(NOW);
    contracts = new ContractRepo(pool, clock);
    planner = new Planner(clients, new KnobRepo(pool), new ObservationRepo(pool, clock), contracts, new MarketIntelRepo(pool, clock), new ShipTaskRepo(pool, clock));
    offered = [offer()];
    price = 100; // 100 units cost 10,000: a loss
    readAt = READ_1;
    credits = 1_000_000;
    accepted = [];
    refuses = false;
    armed = true;
  });

  const discover = () =>
    discoverAndEvaluateContracts({
      pool,
      clock,
      contracts,
      events: new EventLog(pool, clock),
      clients,
      planner,
      ship: SHIP,
      now: clock.now(),
      isArmedLive: () => armed,
    });
  /** A row as an image before this one left it: declined, no read time. */
  const declinedBefore = (overrides: Partial<ContractRecord> = {}) =>
    contracts.record({
      contractId: "C-1",
      tradeSymbol: "IRON_ORE",
      destinationWaypoint: "X1-DEST",
      unitsRequired: 100,
      totalPayment: 5000,
      status: "declined",
      expectedProfit: -99_000,
      cycleHours: 1,
      travelDistance: 40,
      procurementMarket: "X1-MARKET",
      operatorAccepted: false,
      ...overrides,
    });
  /** The first pass declines the offer on the stored rows it is given. */
  const declineNow = async () => {
    await declinedBefore();
    await discover();
  };
  const row = async (): Promise<ContractRecord> => {
    const stored = await contracts.get("C-1");
    if (stored === null) throw new Error("no row");
    return stored;
  };
  const types = async () =>
    (await pool.query<{ type: string }>("SELECT type FROM event_log ORDER BY id")).rows.map((r) => r.type);

  it("accepts a declined offer once fresh prices make it pass", async () => {
    await declineNow();
    price = 10;
    readAt = READ_2;

    await discover();

    expect(accepted).toEqual(["C-1"]);
    expect(await row()).toMatchObject({ status: "accepted", operatorAccepted: false, procurementMarket: "X1-MARKET" });
    expect((await row()).expectedProfit).toBeGreaterThan(0);
    expect(await types()).toEqual(expect.arrayContaining(["contract_evaluated", "contract_accepted"]));
  });

  it("judges a row from before once, on the stored prices as they are", async () => {
    await declinedBefore();
    price = 10;

    await discover();

    expect(accepted).toEqual(["C-1"]);
  });

  it("does not judge again while no market was read anew", async () => {
    await declineNow();
    const before = await row();
    price = 10;

    await discover();

    expect(accepted).toEqual([]);
    expect(await row()).toEqual(before);
  });

  it("shows the latest figures, and writes an event only when the result changed", async () => {
    await declineNow();
    const written = (await types()).length;

    readAt = READ_2;
    await discover();
    expect((await types()).length).toBe(written);

    price = 90;
    readAt = "2025-12-31T12:00:00Z";
    await discover();
    expect((await types()).length).toBe(written + 1);
    expect((await row()).status).toBe("declined");
    expect((await row()).expectedProfit).toBeGreaterThan(-5000);
  });

  it("keeps the reserve floor, and says so", async () => {
    await declineNow();
    price = 10;
    readAt = READ_2;
    credits = 0;
    await pool.query("UPDATE knob SET value = 50000 WHERE name = 'credit.reserveFloor'");

    await discover();

    expect(accepted).toEqual([]);
    expect(await row()).toMatchObject({ status: "declined", declineReason: "reserve-floor" });
  });

  it("leaves an offer whose accept deadline passed as it is", async () => {
    await declinedBefore();
    offered = [offer({ deadlineToAccept: NOW.toISOString() })];
    price = 10;

    await discover();

    expect(accepted).toEqual([]);
    expect(await row()).toMatchObject({ status: "declined", expectedProfit: -99_000 });
  });

  it("writes and accepts nothing when the autopilot is not live", async () => {
    await declinedBefore();
    price = 10;
    armed = false;

    await discover();

    expect(accepted).toEqual([]);
    expect(await row()).toMatchObject({ status: "declined", expectedProfit: -99_000 });
  });

  it("two runs at once accept once", async () => {
    await declinedBefore();
    price = 10;

    await Promise.all([discover(), discover()]);

    expect(accepted).toEqual(["C-1"]);
    expect((await types()).filter((t) => t === "contract_accepted")).toHaveLength(1);
  });

  it("leaves an offer alone while an earlier accept's outcome is unknown", async () => {
    await declinedBefore();
    await new EventLog(pool, clock).append("contract_accept_attempted", { contractId: "C-1", outcome: "started", attemptedAt: NOW.toISOString() });
    price = 10;

    await discover();

    expect(accepted).toEqual([]);
    expect((await row()).status).toBe("declined");
  });

  it("asks a game that refused again only after new prices", async () => {
    await declinedBefore();
    price = 10;
    refuses = true;

    await expect(discover()).rejects.toThrow("refused");
    await discover();

    expect(accepted).toEqual(["C-1"]);
    expect((await row()).status).toBe("declined");
  });

  describe("fuel price prior", () => {
    const NAME = "fuel.creditsPerUnitDistancePrior";
    const oldDefault = (value: number) => pool.query("UPDATE knob SET value = $1, default_value = 5 WHERE name = $2", [value, NAME]);
    const value = () => new KnobRepo(pool).get(NAME);

    it("defaults to 0.8", async () => {
      expect(await value()).toBe(0.8);
    });

    it("moves a stored old default nobody set", async () => {
      await oldDefault(5);
      expect(await syncKnobDefinitions(pool)).toEqual([expect.objectContaining({ name: NAME, previousValue: 5, newValue: 0.8 })]);
      expect(await value()).toBe(0.8);
    });

    it("keeps a value set by hand, the old default included", async () => {
      await oldDefault(2);
      await syncKnobDefinitions(pool);
      expect(await value()).toBe(2);

      await oldDefault(5);
      await new EventLog(pool, clock).append("knob_changed", { name: NAME, previousValue: 2, newValue: 5 });
      await syncKnobDefinitions(pool);
      expect(await value()).toBe(5);
    });
  });
});
