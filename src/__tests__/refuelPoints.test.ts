import type { Pool } from "pg";
import { discoverAndEvaluateContracts } from "../contractDiscovery";
import { ContractRepo, type ContractRecord } from "../contractRepo";
import { createPool, migrate } from "../db";
import { EventLog } from "../eventLog";
import { UpstreamCallError, type Contract, type MarketData, type ShipSnapshot, type WaypointSummary } from "../gameClients";
import { KnobRepo } from "../knobs";
import { MarketIntelRepo } from "../marketIntelRepo";
import { ObservationRepo } from "../observations";
import { Planner } from "../planner";
import { databaseUrl } from "../testSupport/databaseUrl";
import { liveContracts } from "../testSupport/liveContracts";
import { FakeClock } from "../testSupport/fakeClock";
import { fakeGameClients, storedMarketsOf } from "../testSupport/fakeGameClients";
import { resetDatabase } from "../testSupport/resetDatabase";
import { isMarketplace } from "../refuelPoints";
import { ShipTaskRepo } from "../shipTaskRepo";

// meta#394: a route may only stop to refuel where the stored market row shows FUEL sold.
const NOW = new Date("2026-01-01T00:00:00Z");

const waypoint = (symbol: string, x: number, y: number, type = "PLANET", traits = ["MARKETPLACE"]): WaypointSummary => ({
  symbol,
  type,
  x,
  y,
  traits: traits.map((t) => ({ symbol: t })),
});

const shipAt = (at: string, fuel = 100, symbol = "S-1"): ShipSnapshot => ({
  symbol,
  nav: { systemSymbol: "X1", waypointSymbol: at, status: "DOCKED", route: { arrival: NOW.toISOString() } },
  cooldown: { expiration: null },
  fuel: { current: fuel, capacity: 100 },
  cargo: { units: 0, capacity: 10, inventory: [] },
});

const fuelRow = (symbol: string): MarketData => ({ symbol, exchange: [{ symbol: "FUEL" }] });
const goods = [{ symbol: "IRON_ORE", sellPrice: 1, purchasePrice: 1 }];

/** HOME and the target are 150 apart; GAP lies on the line between them; SELL is a small detour (85 then 76). */
const HOME = waypoint("X1-HOME", 0, 0);
const GAP = waypoint("X1-GAP", 60, 0);
const SELL = waypoint("X1-SELL", 80, 30);
const BELT = waypoint("X1-BELT", 150, 0, "ASTEROID_FIELD", []);
const FAR = waypoint("X1-FAR", 150, 0);
/** FUEL beyond the targets, so a ship there can leave again (meta#456). */
const BEYOND = waypoint("X1-BEYOND", 155, 0);

type Row = MarketData | null | "failed";

describe("a refuel point is a waypoint that sells FUEL", () => {
  let pool: Pool;
  let contracts: ContractRepo;
  let rows: Map<string, Row>;
  let storedReads: string[];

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
    rows = new Map();
    storedReads = [];
  });

  const getStoredMarket = (symbol: string): Promise<MarketData | null> => {
    storedReads.push(symbol);
    const row = rows.get(symbol) ?? null;
    return row === "failed" ? Promise.reject(new UpstreamCallError("down", "unavailable")) : Promise.resolve(row);
  };
  const plannerOver = (waypoints: WaypointSummary[]) => {
    const clients = fakeGameClients({
      getContracts: () => Promise.resolve(liveContracts("C-1")),
      getSystemWaypoints: () => Promise.resolve(waypoints),
      getAgent: () => Promise.resolve({ credits: 1_000_000 }),
      getStoredMarket,
      getStoredMarkets: storedMarketsOf(getStoredMarket, waypoints.filter(isMarketplace)),
    });
    return new Planner(clients, new KnobRepo(pool), new ObservationRepo(pool, new FakeClock(NOW)), contracts, new MarketIntelRepo(pool, new FakeClock(NOW)), new ShipTaskRepo(pool, new FakeClock(NOW)));
  };
  const assign = (waypoints: WaypointSummary[], ship: ShipSnapshot, pin: "mining" | "scout" | "contract") =>
    plannerOver(waypoints).assignTarget({ ship, now: NOW, fleet: [ship], pin });

  const record = (overrides: Partial<ContractRecord> = {}): ContractRecord => ({
    contractId: "C-1",
    tradeSymbol: "IRON_ORE",
    destinationWaypoint: "X1-FAR",
    unitsRequired: 2,
    totalPayment: 100_000,
    status: "accepted",
    expectedProfit: 90_000,
    cycleHours: 1,
    travelDistance: 150,
    procurementMarket: "X1-HOME",
    operatorAccepted: false,
    ...overrides,
  });

  describe.each<[string, Row]>([
    ["a row without FUEL", { symbol: "X1-GAP", exchange: [{ symbol: "IRON_ORE" }] }],
    ["FUEL only in imports", { symbol: "X1-GAP", ...{ imports: [{ symbol: "FUEL" }] } }],
    ["no stored row", null],
  ])("a stop with %s", (_name, gapRow) => {
    beforeEach(() => {
      rows.set("X1-HOME", fuelRow("X1-HOME"));
      rows.set("X1-GAP", gapRow);
    });

    it("mining: the field is unreachable, or reached through a FUEL seller", async () => {
      rows.set("X1-BEYOND", fuelRow("X1-BEYOND"));
      expect((await assign([HOME, GAP, BELT, BEYOND], shipAt("X1-HOME"), "mining")).kind).toBe("none");
      rows.set("X1-SELL", { symbol: "X1-SELL", exports: [{ symbol: "FUEL" }] });
      const through = await assign([HOME, GAP, SELL, BELT, BEYOND], shipAt("X1-HOME"), "mining");
      expect(through).toMatchObject({ kind: "mine", asteroidWaypoint: "X1-BELT" });
      expect(through.detail).toMatchObject({ candidates: [{ distance: expect.closeTo(161.6, 1) as number }] });
    });

    it("scouting: the market is unreachable, or reached through a FUEL seller", async () => {
      const only = await assign([HOME, GAP, FAR], shipAt("X1-HOME"), "scout");
      expect(only).not.toMatchObject({ scoutWaypoint: "X1-FAR" });
      rows.set("X1-SELL", fuelRow("X1-SELL"));
      const context = await plannerOver([HOME, GAP, SELL, FAR]).loadContext("X1", []);
      const task = { asteroidWaypoint: "X1-FAR", taskKind: "scout" as const, phase: "SCOUT_TRAVEL" as const };
      const current = (waypoints: typeof context) =>
        plannerOver([]).evaluateShip({
          ship: shipAt("X1-HOME"), task: task as never, taskContract: null, context: waypoints, accepted: [], marketIntel: [], claimedMarkets: new Set(), now: NOW,
        }).current?.creditsPerHour;
      expect(current(context)).toEqual(expect.any(Number));
      expect(current(await plannerOver([HOME, GAP, FAR]).loadContext("X1", []))).toBeNull();
    });

    it("contracts: the delivery is unreachable, or reached through a FUEL seller", async () => {
      await contracts.record(record());
      expect((await assign([HOME, GAP, FAR], shipAt("X1-HOME"), "contract")).kind).toBe("none");
      rows.set("X1-SELL", fuelRow("X1-SELL"));
      const through = await assign([HOME, GAP, SELL, FAR], shipAt("X1-HOME"), "contract");
      expect(through.detail).toMatchObject({ contractTravelDistance: 161.6 });
    });
  });

  it("a fuel station by type alone does not count", async () => {
    const station = waypoint("X1-GAP", 60, 0, "FUEL_STATION");
    rows.set("X1-BEYOND", fuelRow("X1-BEYOND"));
    expect((await assign([HOME, station, BELT, BEYOND], shipAt("X1-HOME"), "mining")).kind).toBe("none");
    rows.set("X1-GAP", fuelRow("X1-GAP"));
    expect((await assign([HOME, station, BELT, BEYOND], shipAt("X1-HOME"), "mining")).kind).toBe("mine");
  });

  it("cold store: a target within the fuel aboard is still assigned", async () => {
    expect(await assign([HOME, waypoint("X1-BELT", 40, 0, "ASTEROID_FIELD", [])], shipAt("X1-HOME", 80), "mining")).toMatchObject({ kind: "mine" });
  });

  it("an error that is not an upstream failure is not taken for 'no fuel'", async () => {
    const clients = fakeGameClients({ getSystemWaypoints: () => Promise.resolve([HOME]), getAgent: () => Promise.resolve({ credits: 1 }) });
    const planner = new Planner(clients, new KnobRepo(pool), new ObservationRepo(pool, new FakeClock(NOW)), contracts, new MarketIntelRepo(pool, new FakeClock(NOW)), new ShipTaskRepo(pool, new FakeClock(NOW)));
    await expect(planner.loadContext("X1", [])).rejects.toThrow("unexpected client call: getStoredMarkets");
  });

  it("one walk with several idle ships reads each marketplace's row once", async () => {
    const planner = plannerOver([HOME, GAP, FAR, BELT]);
    const fleet = ["A", "B", "C"].map((s) => shipAt("X1-HOME", 100, s));
    const walk = await planner.openWalk(fleet);
    for (const ship of fleet) await planner.assignTarget({ ship, now: NOW, fleet, walk });
    expect(storedReads.sort()).toEqual(["X1-FAR", "X1-GAP", "X1-HOME"]);
  });

  describe("the first contract leg, per ship", () => {
    // 60 to the market: within a full tank, not within 40 units aboard.
    const world = [HOME, GAP, waypoint("X1-DEST", 70, 0, "PLANET", [])];
    const job = record({ procurementMarket: "X1-GAP", destinationWaypoint: "X1-DEST", travelDistance: 70 });

    it("flies on the fuel aboard unless the ship stands at a refuel point", async () => {
      await contracts.record(job);
      expect((await assign(world, shipAt("X1-HOME", 40), "contract")).kind).toBe("none");
      rows.set("X1-HOME", fuelRow("X1-HOME"));
      expect((await assign(world, shipAt("X1-HOME", 40), "contract")).kind).toBe("contract");
    });
  });

  describe("the second contract leg from a market without FUEL", () => {
    // 60 to the market, 50 on: 40 is left there from a full tank.
    const world = [HOME, GAP, waypoint("X1-DEST", 110, 0, "PLANET", [])];
    const job = record({ procurementMarket: "X1-GAP", destinationWaypoint: "X1-DEST", travelDistance: 110 });

    it("flies on what is left after the first leg", async () => {
      rows.set("X1-HOME", fuelRow("X1-HOME"));
      await contracts.record(job);
      expect((await assign(world, shipAt("X1-HOME"), "contract")).kind).toBe("none");
      rows.set("X1-GAP", fuelRow("X1-GAP"));
      expect((await assign(world, shipAt("X1-HOME"), "contract")).kind).toBe("contract");
    });
  });

  describe("discovery", () => {
    const offer = (destinationSymbol: string): Contract => ({
      id: "C-1",
      factionSymbol: "COSMIC",
      type: "PROCUREMENT",
      terms: {
        deadline: "2026-06-01T00:00:00Z",
        payment: { onAccepted: 1000, onFulfilled: 100_000 },
        deliver: [{ tradeSymbol: "IRON_ORE", destinationSymbol, unitsRequired: 2, unitsFulfilled: 0 }],
      },
      accepted: false,
      fulfilled: false,
      expiration: "2026-07-01T00:00:00Z",
      deadlineToAccept: "2026-02-01T00:00:00Z",
    });

    /** `markets` are what the game answers; `rows` is what is stored, empty on a cold store. A live read is stored. */
    const discover = async (
      waypoints: WaypointSummary[],
      markets: MarketData[],
      at: string,
      destination: string,
      acceptContract = () => Promise.resolve({} as never)
    ) => {
      const marketReads: string[] = [];
      const clients = fakeGameClients({
        getStoredMarket,
        getStoredMarkets: storedMarketsOf(getStoredMarket, waypoints.filter(isMarketplace)),
        getContracts: () => Promise.resolve([offer(destination)]),
        getSystemWaypoints: () => Promise.resolve(waypoints),
        getAgent: () => Promise.resolve({ credits: 1_000_000 }),
        getShips: () => Promise.resolve([shipAt(at)]),
        getFreshMarket: (symbol: string) => {
          marketReads.push(symbol);
          const market = markets.find((m) => m.symbol === symbol) ?? { symbol };
          rows.set(symbol, market);
          return Promise.resolve(market);
        },
        acceptContract,
      });
      const planner = new Planner(clients, new KnobRepo(pool), new ObservationRepo(pool, new FakeClock(NOW)), contracts, new MarketIntelRepo(pool, new FakeClock(NOW)), new ShipTaskRepo(pool, new FakeClock(NOW)));
      await discoverAndEvaluateContracts({
        pool, clock: new FakeClock(NOW), contracts, events: new EventLog(pool, new FakeClock(NOW)), clients, planner, ship: shipAt(at), now: NOW, isArmedLive: () => true,
      });
      return { marketReads, row: await contracts.get("C-1") };
    };

    it("counts the pass's own market reads, so a route through a FUEL seller is accepted on a cold store", async () => {
      // The delivery point sells FUEL itself, so the ship can leave it (meta#456).
      const markets: MarketData[] = [{ symbol: "X1-HOME", tradeGoods: goods }, fuelRow("X1-SELL"), fuelRow("X1-FAR")];
      const { marketReads, row } = await discover([HOME, SELL, FAR], markets, "X1-HOME", "X1-FAR");
      expect(row).toMatchObject({ status: "accepted", procurementMarket: "X1-HOME" });
      expect(marketReads.sort()).toEqual(["X1-FAR", "X1-HOME", "X1-SELL"]);
    });

    it("takes stored rows, scouted prices included, and reads no market live (meta#480)", async () => {
      for (const row of [{ symbol: "X1-HOME", tradeGoods: goods }, fuelRow("X1-SELL"), fuelRow("X1-FAR")]) rows.set(row.symbol, row);
      const { marketReads, row } = await discover([HOME, SELL, FAR], [], "X1-HOME", "X1-FAR");
      expect(row).toMatchObject({ status: "accepted", procurementMarket: "X1-HOME" });
      expect(marketReads).toEqual([]);
    });

    it("reads live only the markets nobody has stored (meta#480)", async () => {
      rows.set("X1-HOME", { symbol: "X1-HOME", tradeGoods: goods });
      const { marketReads, row } = await discover([HOME, SELL, FAR], [fuelRow("X1-SELL"), fuelRow("X1-FAR")], "X1-HOME", "X1-FAR");
      expect(row).toMatchObject({ status: "accepted", procurementMarket: "X1-HOME" });
      expect(marketReads.sort()).toEqual(["X1-FAR", "X1-SELL"]);
    });

    it("reads no market live again on the tick after a failed accept (meta#480)", async () => {
      const markets: MarketData[] = [{ symbol: "X1-HOME", tradeGoods: goods }, fuelRow("X1-SELL"), fuelRow("X1-FAR")];
      const refuse = () => Promise.reject(new UpstreamCallError("down", "unavailable"));
      await expect(discover([HOME, SELL, FAR], markets, "X1-HOME", "X1-FAR", refuse)).rejects.toThrow("down");
      const { marketReads, row } = await discover([HOME, SELL, FAR], markets, "X1-HOME", "X1-FAR");
      expect(row).toMatchObject({ status: "accepted" });
      expect(marketReads).toEqual([]);
    });

    it("ends the pass on a failed stored read, with no live read and no decision (meta#480)", async () => {
      rows.set("X1-HOME", "failed");
      await expect(discover([HOME, SELL, FAR], [], "X1-HOME", "X1-FAR")).rejects.toThrow("down");
      expect(await contracts.get("C-1")).toBeNull();
    });

    it("declines a route whose only stop sells no FUEL", async () => {
      // The ship can refuel where it stands, so it is not stuck (meta#500) and the route alone is judged.
      const markets: MarketData[] = [{ ...fuelRow("X1-HOME"), tradeGoods: goods }, { symbol: "X1-GAP" }];
      const { row } = await discover([HOME, GAP, FAR], markets, "X1-HOME", "X1-FAR");
      expect(row).toMatchObject({ status: "declined" });
    });

    it("does not decline a market without FUEL that is far from this ship but near a refuel point", async () => {
      // The ship is 90 from the market: 10 left. The refuel point is 10 from it: 90 left for the 50 to the delivery.
      const world = [HOME, waypoint("X1-FUEL", 80, 0), waypoint("X1-SHOP", 90, 0), waypoint("X1-DEST", 140, 0, "PLANET", []), BEYOND];
      const markets: MarketData[] = [fuelRow("X1-FUEL"), { symbol: "X1-SHOP", tradeGoods: goods }, fuelRow("X1-BEYOND")];
      const { row } = await discover(world, markets, "X1-HOME", "X1-DEST");
      expect(row).toMatchObject({ status: "accepted", procurementMarket: "X1-SHOP" });
    });
  });
});
