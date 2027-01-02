import type { Pool } from "pg";
import { acceptByHand } from "../contractDecisions";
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
  /** Null: a live market read fails the test. */
  let liveReads: string[] | null;
  let ship: ShipSnapshot;
  let extraRows: MarketData[];
  let fuelAtMarket: boolean;
  let reconciledAt: string | null;
  let shipsRead: () => unknown;
  let passedOn: number;
  let liveAnswers: boolean[];
  /** The timeout of each accept call, and whether the marker stood when it was made. */
  let calls: { timeoutMs: number | undefined; marked: boolean }[];

  const market = (): MarketData => ({
    symbol: "X1-MARKET",
    readAt,
    exchange: fuelAtMarket ? [{ symbol: "FUEL" }] : [],
    tradeGoods: [{ symbol: "IRON_ORE", sellPrice: 1, purchasePrice: price }],
  });

  // X1-OTHER is never stored.
  const clients = fakeGameClients({
    getSystemWaypoints: () => Promise.resolve(WAYPOINTS),
    getStoredMarkets: () => Promise.resolve([market(), ...extraRows]),
    getFreshMarket: (symbol: string) => {
      if (liveReads === null) return Promise.reject(new Error(`unexpected live read of ${symbol}`));
      liveReads.push(symbol);
      return Promise.resolve({ symbol });
    },
    getAgent: () => Promise.resolve({ credits }),
    getContracts: () => Promise.resolve(offered),
    getShips: async () => {
      await shipsRead();
      return [ship];
    },
    getCopyStatus: () => Promise.resolve({ lastReconciledAt: reconciledAt, reconciling: false, startedAt: NOW.toISOString(), latestDifferenceId: 0 }),
    acceptContract: async (id: string, timeoutMs?: number) => {
      accepted.push(id);
      const marks = await pool.query("SELECT 1 FROM event_log WHERE type = 'contract_accept_attempted'");
      calls.push({ timeoutMs, marked: marks.rows.length > 0 });
      if (refuses) throw new UpstreamCallError("refused", "rejected");
      return {} as never;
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
    liveReads = null;
    ship = SHIP;
    extraRows = [];
    fuelAtMarket = true;
    reconciledAt = null;
    shipsRead = () => undefined;
    passedOn = 0;
    liveAnswers = [];
    calls = [];
  });

  const discover = () =>
    discoverAndEvaluateContracts({
      pool,
      clock,
      contracts,
      events: new EventLog(pool, clock),
      clients,
      planner,
      ship,
      now: clock.now(),
      isArmedLive: () => liveAnswers.shift() ?? armed,
      onPassedOn: () => {
        passedOn += 1;
      },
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

  it("marks the attempt before the call, and gives the game as long as the press does", async () => {
    await declinedBefore();
    price = 10;

    await discover();

    expect(calls).toEqual([{ timeoutMs: 35_000, marked: true }]);
  });

  it("sends nothing when a Pause lands after the row was written", async () => {
    await declinedBefore();
    price = 10;
    liveAnswers = [true, false];

    await discover();

    expect(accepted).toEqual([]);
  });

  it("asks a refusing game again only on newer prices, also once the attempt is reconciled", async () => {
    await declinedBefore();
    price = 10;
    refuses = true;
    await expect(discover()).rejects.toThrow("refused");
    reconciledAt = "2026-01-01T01:00:00Z";

    await discover();
    expect(accepted).toEqual(["C-1"]);

    readAt = READ_2;
    await expect(discover()).rejects.toThrow("refused");
    expect(accepted).toEqual(["C-1", "C-1"]);
  });

  it("keeps the profit threshold", async () => {
    await declinedBefore();
    price = 10;
    await pool.query("UPDATE knob SET value = 4000 WHERE name = 'contract.minProfitThreshold'");

    await discover();

    expect(accepted).toEqual([]);
    expect(await row()).toMatchObject({ status: "declined" });
  });

  it("accepts nothing once the accept deadline passed during the pass's reads", async () => {
    await declinedBefore();
    offered = [offer({ deadlineToAccept: "2026-01-01T00:01:00Z" })];
    price = 10;
    shipsRead = () => {
      clock.advance(120_000);
    };

    await discover();

    expect(accepted).toEqual([]);
    expect(await types()).not.toContain("contract_accept_attempted");
  });

  it("accepts nothing at contract.taskWeight 0", async () => {
    await declinedBefore();
    price = 10;
    await pool.query("UPDATE knob SET value = 0 WHERE name = 'contract.taskWeight'");

    await discover();

    expect(accepted).toEqual([]);
    expect(await types()).not.toContain("contract_accept_attempted");
  });

  it("the press and the autopilot at once accept once", async () => {
    await declinedBefore();
    price = 10;

    await Promise.all([discover(), acceptByHand({ pool, clock, clients, knobs: new KnobRepo(pool), planner }, "C-1", "user_operator")]);

    expect(accepted).toEqual(["C-1"]);
  });

  it("judges an offer only from the system it is delivered in, and passes the pass on", async () => {
    await declinedBefore();
    const terms = offer().terms;
    offered = [offer({ terms: { ...terms, deliver: [{ ...terms.deliver[0], destinationSymbol: "X2-DEST" }] } })];
    price = 10;

    await discover();

    expect(await row()).toMatchObject({ status: "declined", expectedProfit: -99_000 });
    expect(passedOn).toBe(1);
  });

  it("passes the pass on where this ship left the declined offer for its flight mode", async () => {
    await declinedBefore();
    planner.leave(SHIP, "C-1", clock.now());

    await discover();

    expect(passedOn).toBe(1);
  });

  it("a pass for a declined offer alone does not bar the ship over a market nobody stored", async () => {
    await declinedBefore();
    // No FUEL in the stored rows, and X1-OTHER, never stored, in reach: it may sell some.
    fuelAtMarket = false;
    ship = { ...SHIP, fuel: { current: 30, capacity: 100 } };

    await discover();

    await expect(planner.canGetAway(ship, new Map(), clock.now())).resolves.toBe(true);
  });

  it("does not judge again for a newer row of a waypoint that is no marketplace", async () => {
    await declineNow();
    extraRows = [{ symbol: "X1-DEST", readAt: READ_2 }];
    await discover();
    const judged = await pool.query("SELECT evaluated_at FROM contract");
    clock.advance(60_000);

    await discover();

    expect((await pool.query("SELECT evaluated_at FROM contract")).rows).toEqual(judged.rows);
  });

  /** meta#639: `contract.taskWeight` 0 switches contracts off. */
  describe("contracts switched off", () => {
    const weight = (value: number) => pool.query("UPDATE knob SET value = $1 WHERE name = 'contract.taskWeight'", [value]);

    it("neither judges nor accepts a new offer, and does both once the weight is back", async () => {
      await weight(0);
      price = 10;
      liveReads = [];

      await discover();

      expect(accepted).toEqual([]);
      expect(await contracts.get("C-1")).toBeNull();
      expect(await types()).toEqual([]);

      await weight(1);
      await discover();

      expect(accepted).toEqual(["C-1"]);
    });

    it("accepts nothing when switched off during the pass's reads", async () => {
      price = 10;
      liveReads = [];
      shipsRead = () => weight(0);

      await discover();

      expect(accepted).toEqual([]);
      expect(await contracts.get("C-1")).toBeNull();
    });

    it("reads no market for a new offer", async () => {
      await weight(0);
      liveReads = [];

      await discover();

      expect(liveReads).toEqual([]);
    });

    it("still takes over and refreshes a contract the game shows accepted", async () => {
      await weight(0);
      liveReads = [];
      offered = [offer({ accepted: true })];

      await discover();

      expect(await row()).toMatchObject({ status: "accepted", unitsRequired: 100 });

      const terms = offer().terms;
      offered = [offer({ accepted: true, terms: { ...terms, deliver: [{ ...terms.deliver[0], unitsFulfilled: 40 }] } })];
      await discover();

      expect((await row()).unitsRequired).toBe(60);
    });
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

    it("moves it once only", async () => {
      await oldDefault(5);
      await syncKnobDefinitions(pool);
      await pool.query("UPDATE knob SET value = 5 WHERE name = $1", [NAME]);
      await syncKnobDefinitions(pool);
      expect(await value()).toBe(5);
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
