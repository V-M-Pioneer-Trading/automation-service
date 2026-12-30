import { UpstreamCallError, type MarketData, type ShipSnapshot } from "../gameClients";
import { Rig, SHIP, surveyOf } from "../testSupport/pauseHarness";

jest.mock("../gameClients", () => ({
  ...jest.requireActual<object>("../gameClients"),
  createGameClients: () => jest.requireActual<{ delegatingClients: () => unknown }>("../testSupport/pauseHarness").delegatingClients(),
}));

// meta#532: one whole mining cycle from an engineered asteroid, over a navigation-service that does what the real one does.
const A1 = "X1-TEST-A1";
const ED5C = "X1-TEST-ED5C";
const H57 = "X1-TEST-H57";
const FAR = "X1-TEST-B7";

const AT: Record<string, { type: string; x: number; traits: string[] }> = {
  [A1]: { type: "PLANET", x: 0, traits: ["MARKETPLACE"] },
  [ED5C]: { type: "ENGINEERED_ASTEROID", x: 11, traits: ["COMMON_METAL_DEPOSITS", "MARKETPLACE"] },
  [H57]: { type: "MOON", x: 29, traits: ["MARKETPLACE"] },
  [FAR]: { type: "ASTEROID_BASE", x: 60, traits: ["MARKETPLACE"] },
};

const priced = (price: number) => [{ symbol: "IRON_ORE", sellPrice: price, purchasePrice: price }];
const refusal = (gameCode: number) => new UpstreamCallError("refused", "rejected", undefined, { status: 400, gameCode });

describe("a mining cycle from an engineered asteroid (meta#532)", () => {
  const rig = new Rig();
  beforeAll(() => rig.start());
  afterAll(() => rig.stop());
  beforeEach(() => rig.reset());
  afterEach(() => rig.close());

  /** The stored market rows, as navigation-service holds them. */
  let rows: Record<string, MarketData>;
  /** What the next extractions answer: a number is a refusal with that game code, else ten ore. */
  let extractions: (number | "ore")[];

  const world = (stored: "with a price" | "with a listing only") => {
    const { game } = rig;
    const listing = (symbol: string): MarketData => ({ symbol, exchange: [{ symbol: "FUEL" }] });
    rows = {
      [A1]: listing(A1),
      [ED5C]: listing(ED5C),
      [H57]: { ...listing(H57), imports: [{ symbol: "IRON_ORE" }], ...(stored === "with a price" ? { tradeGoods: priced(70) } : {}) },
      [FAR]: listing(FAR),
    };
    extractions = [];
    const ship: ShipSnapshot = game.ship;
    ship.nav.waypointSymbol = A1;
    ship.cargo = { units: 0, capacity: 20, inventory: [] };
    ship.fuel = { current: 100, capacity: 100 };
    const load = (units: number) => {
      ship.cargo.units = units;
      ship.cargo.inventory = units > 0 ? [{ symbol: "IRON_ORE", units }] : [];
    };
    const soon = () => rig.clock.now().toISOString();
    const did = <T>(call: string, answer: T): Promise<T> => {
      game.calls.push(call);
      return Promise.resolve(answer);
    };
    Object.assign(game.clients, {
      getSystemWaypoints: () =>
        did("getSystemWaypoints", Object.entries(AT).map(([symbol, w]) => ({ symbol, type: w.type, x: w.x, y: 0, traits: w.traits.map((t) => ({ symbol: t })) }))),
      getStoredMarket: (symbol: string) => did("getStoredMarket", structuredClone(rows[symbol])),
      // The signed-in read asks the game, which sends prices only where a ship of ours is, and the answer replaces the row.
      getMarket: (symbol: string) => {
        const here = ship.nav.waypointSymbol === symbol;
        const { tradeGoods, ...rest } = rows[symbol];
        rows[symbol] = here ? { ...rest, tradeGoods: tradeGoods ?? priced(70) } : rest;
        return did(`getMarket ${symbol}`, structuredClone(rows[symbol]));
      },
      getFreshMarket: (symbol: string) => {
        if (ship.nav.waypointSymbol === symbol) rows[symbol] = { ...rows[symbol], tradeGoods: priced(70) };
        return did(`getFreshMarket ${symbol}`, structuredClone(rows[symbol]));
      },
      orbit: () => {
        ship.nav.status = "IN_ORBIT";
        return did("orbit", {});
      },
      dock: () => {
        ship.nav.status = "DOCKED";
        return did("dock", {});
      },
      navigate: (_ship: string, to: string) => {
        ship.nav.waypointSymbol = to;
        ship.fuel.current -= 10;
        return did(`navigate ${to}`, { data: { nav: { status: "IN_TRANSIT", route: { arrival: soon() } } } });
      },
      refuel: () => {
        ship.fuel.current = ship.fuel.capacity;
        return did("refuel", { data: { transaction: { units: 1, totalPrice: 70 } } });
      },
      survey: () => did("survey", { data: { surveys: [surveyOf()], cooldown: { expiration: soon() } } }),
      extractWithSurvey: () => {
        const next = extractions.shift() ?? "ore";
        game.calls.push("extract");
        if (next !== "ore") return Promise.reject(refusal(next));
        load(ship.cargo.units + 10);
        return Promise.resolve({ data: { extraction: { yield: { symbol: "IRON_ORE", units: 10 } }, cooldown: { expiration: soon() } } });
      },
      sell: () => {
        const units = ship.cargo.units;
        load(0);
        return did("sell", { data: { transaction: { totalPrice: units * 70 } } });
      },
    });
    return { ship, load };
  };

  const until = async (event: string, max = 60) => {
    for (let i = 0; i < max; i++) {
      if ((await rig.events(event)).length > 0) return;
      await rig.tick();
      rig.clock.advance(1000);
    }
    throw new Error(`no ${event}`);
  };

  it.each(["with a price", "with a listing only"] as const)(
    "travels, surveys, extracts past a used-up survey and sells at the buyer stored %s, leaving scouted prices alone",
    async (stored) => {
      world(stored);
      rows[FAR] = { ...rows[FAR], tradeGoods: [{ symbol: "COPPER_ORE", sellPrice: 99, purchasePrice: 99 }] };
      extractions = ["ore", 4224];
      await rig.arm();
      await until("mining_cycle_complete");

      const { calls } = rig.game;
      expect(calls.filter((c) => c.startsWith("navigate"))).toEqual([`navigate ${ED5C}`, `navigate ${H57}`]);
      expect(rig.game.count("survey")).toBe(2);
      expect(rig.game.count("extract")).toBe(3);
      expect(rig.game.count("sell")).toBe(1);
      expect((await rig.events("mining_cycle_complete"))[0].detail).toMatchObject({ asteroidWaypoint: ED5C, revenue: 1400, unitsExtracted: 20 });
      // Only the market the ship docked at was read signed in; the price nobody is standing at survived.
      expect(calls.filter((c) => c.startsWith("getMarket ")).every((c) => c === `getMarket ${H57}`)).toBe(true);
      expect(rows[FAR].tradeGoods).toHaveLength(1);
    }
  );

  const extracting = async (units: number, tradeSymbol: string | null) => {
    const { ship, load } = world("with a price");
    ship.nav.waypointSymbol = ED5C;
    load(units);
    await rig.arm();
    await rig.seed({ phase: "EXTRACT", taskKind: "mining", asteroidWaypoint: ED5C, survey: surveyOf(), tradeSymbol });
  };

  it.each([4224, 4221, 4220])("surveys again after refusal %d, with ore aboard or without", async (code) => {
    for (const units of [0, 10]) {
      await rig.seed({ phase: "IDLE" });
      await extracting(units, units > 0 ? "IRON_ORE" : null);
      extractions = [code];
      await rig.tick();
      expect(await rig.one()).toMatchObject({ phase: "SURVEY", tradeSymbol: units > 0 ? "IRON_ORE" : null });
    }
  });

  it.each([4253, 4261])("sells what is aboard after refusal %d", async (code) => {
    await extracting(10, "IRON_ORE");
    extractions = [code];
    await rig.tick();
    expect(await rig.one()).toMatchObject({ phase: "TRAVEL_TO_MARKET" });
    expect(await rig.events("mining_extract_refused")).toHaveLength(1);
  });

  it("drops the mark of ore emptied by hand so that the next refusal counts", async () => {
    await extracting(0, "IRON_ORE");
    extractions = [4253, 4253, 4253, 4253];
    await rig.tick();
    expect(await rig.one()).toMatchObject({ phase: "EXTRACT", tradeSymbol: null });
    await rig.tick(3);
    expect(await rig.events("mining_task_failed")).toHaveLength(1);
  });

  it("keeps retrying any other refusal while ore is aboard", async () => {
    await extracting(10, "IRON_ORE");
    extractions = [4000, 4000, 4000, 4000];
    await rig.tick(4);
    expect(await rig.one()).toMatchObject({ phase: "EXTRACT", tradeSymbol: "IRON_ORE", asteroidWaypoint: ED5C });
    expect(await rig.events("mining_task_failed")).toHaveLength(0);
  });

  it("lists mining in the evaluation", async () => {
    world("with a price");
    await rig.arm("shadow");
    const request = (await import("supertest")).default;
    const { bearer } = await import("../testSupport/authTokens");
    const res = await request(rig.app).get("/api/automation/v1/planner/evaluation").set("Authorization", bearer());
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toContain(`"kind":"mining","target":"${ED5C}"`);
    expect(SHIP).toBeDefined();
  });
});
