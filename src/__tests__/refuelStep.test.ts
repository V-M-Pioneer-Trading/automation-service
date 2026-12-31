import { ContractRepo } from "../contractRepo";
import type { MarketData } from "../gameClients";
import type { ShipTask } from "../shipTaskRepo";
import { BELT, contractOf, DEST, MARKET, Rig, SHIP } from "../testSupport/pauseHarness";

jest.mock("../gameClients", () => ({
  ...jest.requireActual<object>("../gameClients"),
  createGameClients: () => jest.requireActual<{ delegatingClients: () => unknown }>("../testSupport/pauseHarness").delegatingClients(),
}));

// meta#394: the refuel step of a task sends a refuel only where FUEL is sold.
const FUEL: MarketData = { symbol: MARKET, exchange: [{ symbol: "FUEL" }] };
const DRY: MarketData = { symbol: MARKET, exchange: [{ symbol: "IRON_ORE" }], tradeGoods: [{ symbol: "IRON_ORE", sellPrice: 10, purchasePrice: 10 }] };

describe("the refuel step (meta#394)", () => {
  const rig = new Rig();
  beforeAll(() => rig.start());
  afterAll(() => rig.stop());
  beforeEach(() => rig.reset());
  afterEach(() => rig.close());

  const halfTank = () => {
    rig.game.ship.nav = { ...rig.game.ship.nav, status: "DOCKED" };
    rig.game.ship.fuel = { current: 50, capacity: 100 };
  };
  const assigned = () =>
    new ContractRepo(rig.pool, rig.clock).record({
      contractId: "C-1",
      tradeSymbol: "IRON_ORE",
      destinationWaypoint: DEST,
      unitsRequired: 20,
      totalPayment: 20_000,
      status: "assigned",
      expectedProfit: 5_000,
      cycleHours: 1,
      travelDistance: 20,
      procurementMarket: MARKET,
      operatorAccepted: false,
    });
  const contractTask: Partial<ShipTask> = {
    taskKind: "contract", phase: "CONTRACT_PURCHASE", contractId: "C-1", marketWaypoint: MARKET, destinationWaypoint: DEST,
  };
  const miningTask: Partial<ShipTask> = { taskKind: "mining", phase: "SELL", asteroidWaypoint: BELT, marketWaypoint: MARKET };
  const scoutTask: Partial<ShipTask> = { taskKind: "scout", phase: "SCOUT_REFRESH", asteroidWaypoint: MARKET };

  const start = async (task: Partial<ShipTask>) => {
    if (task.taskKind === "contract") await assigned();
    rig.game.clients.purchase = () => {
      rig.game.calls.push("purchase");
      return Promise.resolve({ data: { transaction: { totalPrice: 100 } } });
    };
    await rig.seed(task);
    expect((await rig.arm()).status).toBe(200);
  };
  const counts = async () => {
    const row = await rig.tasks().getOrCreate(SHIP);
    return { failureCount: row.failureCount, unrelatedFailureCount: row.unrelatedFailureCount };
  };

  describe.each<[string, MarketData | null]>([["a row without FUEL", DRY], ["no stored row", null]])("with %s", (_name, row) => {
    it.each<[string, Partial<ShipTask>, string]>([
      ["contract", contractTask, "purchase"],
      ["mining", miningTask, "cycle"],
    ])("%s: no refuel is sent, the task moves on and no failure is counted", async (_kind, task, next) => {
      halfTank();
      rig.game.stored = row;
      await start(task);
      await rig.tick();
      expect(rig.game.count("getStoredMarket")).toBeGreaterThan(0);
      expect(rig.game.count("refuel")).toBe(0);
      expect(await counts()).toEqual({ failureCount: 0, unrelatedFailureCount: 0 });
      if (next === "purchase") expect(rig.game.count("purchase")).toBe(1);
      else expect(await rig.events("mining_cycle_complete")).toHaveLength(1);
    });

    it("scout: the market is read, no refuel is sent and no failure is counted", async () => {
      halfTank();
      rig.game.stored = row;
      await start(scoutTask);
      await rig.tick();
      expect(rig.game.count("getStoredMarket")).toBeGreaterThan(0);
      expect(rig.game.count("refuel")).toBe(0);
      expect(rig.game.count("getFreshMarket")).toBe(1);
      expect(await rig.events("scout_market_refresh")).toHaveLength(1);
      expect(await counts()).toEqual({ failureCount: 0, unrelatedFailureCount: 0 });
    });
  });

  it.each<[string, Partial<ShipTask>]>([["contract", contractTask], ["mining", miningTask]])(
    "%s: a failed stored read holds the step, spends only the unrelated budget, and the next good answer refuels",
    async (_kind, task) => {
      halfTank();
      rig.game.stored = "failed";
      await start(task);
      await rig.tick();
      expect(rig.game.count("refuel")).toBe(0);
      expect((await rig.one()).phase).toBe(task.phase);
      expect(await counts()).toEqual({ failureCount: 0, unrelatedFailureCount: 1 });

      rig.game.stored = FUEL;
      await rig.tick();
      expect(rig.game.count("refuel")).toBe(1);
    }
  );

  describe("a first visit: the stored row appears only with the scout's or miner's own read", () => {
    const firstVisit = () => {
      halfTank();
      rig.game.stored = null;
      const read = rig.game.clients.getFreshMarket;
      rig.game.clients.getFreshMarket = async (w) => ({ ...(await read(w)), exchange: [{ symbol: "FUEL" }] });
    };

    it("scout: one market read, then the refuel in the same tick, as one event", async () => {
      firstVisit();
      rig.game.clients.refuel = () => {
        rig.game.calls.push("refuel");
        return Promise.resolve({ data: { transaction: { units: 50, totalPrice: 100 } } });
      };
      await start(scoutTask);
      await rig.tick();
      expect(rig.game.calls.filter((c) => c === "getFreshMarket" || c === "refuel")).toEqual(["getFreshMarket", "refuel"]);
      const events = await rig.events("scout_market_refresh");
      expect(events.map((e) => e.detail)).toEqual([expect.objectContaining({ fuelUnits: 50, fuelCredits: 100 })]);
      expect(await rig.events("scout_refuel")).toHaveLength(0);
    });

    it("scout: a refuel that fails after the read is retried on the next tick's normal path", async () => {
      firstVisit();
      const refuel = rig.game.clients.refuel;
      let failures = 1;
      rig.game.clients.refuel = async (s) => {
        const answer = await refuel(s);
        if (failures-- > 0) throw new Error("refused");
        return answer;
      };
      await start(scoutTask);
      await rig.tick();
      expect((await rig.one()).phase).toBe("SCOUT_REFRESH");
      rig.game.stored = FUEL; // what the signed-in read left behind
      await rig.tick();
      expect(rig.game.count("refuel")).toBe(2);
      expect(await rig.events("scout_refuel")).toHaveLength(1);
      expect(rig.game.count("getFreshMarket")).toBe(1);
    });

    it("mining: the sell reads the market, the next tick refuels", async () => {
      firstVisit();
      rig.game.ship.cargo = { units: 3, capacity: 10, inventory: [{ symbol: "IRON_ORE", units: 3 }] };
      await start({ ...miningTask, tradeSymbol: "IRON_ORE" });
      await rig.tick(); // sells
      expect(rig.game.count("sell")).toBe(1);
      rig.game.stored = FUEL;
      rig.game.ship.cargo = { units: 0, capacity: 10, inventory: [] };
      await rig.tick();
      expect(rig.game.count("refuel")).toBe(1);
    });
  });

  describe("the purchase guard", () => {
    it("a contract needing two trips from a market without FUEL never sends the second purchase, and is released", async () => {
      rig.game.stored = DRY;
      rig.game.offered = [{ ...contractOf("C-1"), accepted: true }];
      // 15 aboard for the 20 to the delivery point: what is left on the second visit.
      halfTank();
      rig.game.ship.fuel.current = 15;
      // meta#490: stored data says it cannot fly there, so the contract goes back at once, with no retries.
      await start(contractTask);
      await rig.tick(2);
      expect(rig.game.count("purchase")).toBe(0);
      expect(await rig.events("delivery_out_of_range")).toHaveLength(1);
      expect((await new ContractRepo(rig.pool, rig.clock).get("C-1"))?.status).toBe("accepted");
    });

    it("fuel for the direct flight aboard is enough", async () => {
      rig.game.stored = DRY;
      halfTank();
      rig.game.ship.fuel.current = 20;
      await start(contractTask);
      await rig.tick();
      expect(rig.game.count("purchase")).toBe(1);
    });
  });
});
