import { UpstreamCallError, type Contract, type ShipSnapshot } from "../gameClients";
import { ContractRepo } from "../contractRepo";
import { contractOf, Rig, SYSTEM } from "../testSupport/pauseHarness";

jest.mock("../gameClients", () => ({
  ...jest.requireActual<object>("../gameClients"),
  createGameClients: () => jest.requireActual<{ delegatingClients: () => unknown }>("../testSupport/pauseHarness").delegatingClients(),
}));

/**
 * meta#545, fleets and ships outside CRUISE: real app and scheduler over a small world that keeps position, fuel and cargo,
 * charges what the flight mode burns and refuses what the game refuses. Several ships, unlike `refuelStops.test.ts`.
 */

const [HOME, MARKET, OTHER, FAR, DEST, BELT] = ["HOME", "MARKET", "OTHER", "FAR", "DEST", "BELT"].map((name) => `X1-TEST-${name}`);

interface Place {
  symbol: string;
  x: number;
  type?: string;
  fuel?: boolean;
  /** IRON_ORE: purchase and sell price. */
  iron?: [number, number];
  /** A marketplace without a stored row. */
  missing?: boolean;
}

const shipAt = (symbol: string, at: string, flightMode: string, fuel = 100, gold = 0, tank = 100): ShipSnapshot => ({
  symbol,
  nav: { systemSymbol: SYSTEM, waypointSymbol: at, status: "IN_ORBIT", flightMode, route: { arrival: "2026-01-01T00:00:00Z" } },
  cooldown: { expiration: null },
  fuel: { current: fuel, capacity: tank },
  cargo: { units: gold, capacity: 10, inventory: gold > 0 ? [{ symbol: "GOLD", units: gold }] : [] },
  engine: { speed: 30 },
  mounts: [],
});

const offerOf = (units: number): Contract => {
  const contract = contractOf("C-1");
  contract.terms.deliver = [{ tradeSymbol: "IRON_ORE", destinationSymbol: DEST, unitsRequired: units, unitsFulfilled: 0 }];
  return contract;
};

describe("ships outside CRUISE in a fleet (meta#545)", () => {
  const rig = new Rig();
  beforeAll(() => rig.start());
  afterAll(() => rig.stop());
  beforeEach(() => rig.reset());
  afterEach(() => rig.close());

  const world = (places: Place[], ships: ShipSnapshot[], offers: Contract[] = []) => {
    const moves: string[] = [];
    const refused: string[] = [];
    let liveReads = 0;
    const at = (symbol: string): Place => places.find((p) => p.symbol === symbol) ?? { symbol, x: 0 };
    const of = (symbol: string): ShipSnapshot => ships.find((s) => s.symbol === symbol) ?? ships[0];
    const isMarket = (p: Place) => p.fuel === true || p.iron !== undefined || p.missing === true;
    const row = (p: Place) => ({
      symbol: p.symbol,
      exchange: p.fuel === true ? [{ symbol: "FUEL" }] : [],
      tradeGoods: p.iron === undefined ? [] : [{ symbol: "IRON_ORE", purchasePrice: p.iron[0], sellPrice: p.iron[1], tradeVolume: 100 }],
    });
    const land = () => {
      for (const s of ships) if (s.nav.status === "IN_TRANSIT" && rig.clock.now() >= new Date(s.nav.route.arrival)) s.nav = { ...s.nav, status: "IN_ORBIT" };
    };
    const act = (name: string, action: string, why: string | null): ShipSnapshot => {
      land();
      const ship = of(name);
      const what = `${name} ${action} @${ship.nav.waypointSymbol}`;
      const no = ship.nav.status === "IN_TRANSIT" ? "in transit" : why;
      if (no !== null) {
        refused.push(`${what}: ${no}`);
        throw new UpstreamCallError(`${what}: ${no}`, "rejected");
      }
      moves.push(what);
      return ship;
    };
    const docked = (name: string) => (of(name).nav.status === "DOCKED" ? null : "not docked");
    const hold = (ship: ShipSnapshot, good: string, change: number) => {
      const units = (ship.cargo.inventory.find((i) => i.symbol === good)?.units ?? 0) + change;
      const inventory = [...ship.cargo.inventory.filter((i) => i.symbol !== good), { symbol: good, units }].filter((i) => i.units > 0);
      ship.cargo = { ...ship.cargo, inventory, units: inventory.reduce((sum, i) => sum + i.units, 0) };
    };
    Object.assign(rig.game.clients, {
      getShips: () => {
        land();
        return Promise.resolve(structuredClone(ships));
      },
      getShip: (name: string) => {
        land();
        return Promise.resolve(structuredClone(of(name)));
      },
      getAgent: () => Promise.resolve({ credits: 1_000_000 }),
      getContracts: () => Promise.resolve(structuredClone(offers)),
      getSystemWaypoints: () =>
        Promise.resolve(
          places.map((p) => ({ symbol: p.symbol, type: p.type ?? "PLANET", x: p.x, y: 0, traits: isMarket(p) ? [{ symbol: "MARKETPLACE" }] : [] }))
        ),
      getStoredMarkets: () => Promise.resolve(places.filter((p) => isMarket(p) && p.missing !== true).map(row)),
      getStoredMarket: (symbol: string) => Promise.resolve(at(symbol).missing === true ? null : row(at(symbol))),
      getFreshMarket: (symbol: string) => {
        liveReads++;
        return Promise.resolve(row(at(symbol)));
      },
      acceptContract: (id: string) => {
        moves.push(`accept ${id}`);
        for (const c of offers) c.accepted = true;
        return Promise.resolve({});
      },
      fulfillContract: () => {
        for (const c of offers) c.fulfilled = true;
        return Promise.resolve({});
      },
      navigate: (name: string, to: string) => {
        land();
        const ship = of(name);
        const mode = ship.nav.flightMode;
        const length = Math.max(1, Math.round(Math.abs(at(to).x - at(ship.nav.waypointSymbol).x)));
        const cost = mode === "DRIFT" ? 1 : mode === "BURN" ? 2 * length : length;
        act(name, `navigate->${to}`, ship.nav.status !== "IN_ORBIT" ? "not in orbit" : cost > ship.fuel.current ? "fuel" : null);
        ship.fuel = { ...ship.fuel, current: ship.fuel.current - cost };
        const departureTime = rig.clock.now().toISOString();
        const arrival = new Date(rig.clock.now().getTime() + 60_000).toISOString();
        const origin = { symbol: ship.nav.waypointSymbol, x: at(ship.nav.waypointSymbol).x, y: 0 };
        const route = { departureTime, arrival, origin, destination: { symbol: to, x: at(to).x, y: 0 } };
        ship.nav = { ...ship.nav, waypointSymbol: to, status: "IN_TRANSIT", route };
        return Promise.resolve({ data: { nav: { ...ship.nav }, fuel: { consumed: { amount: cost } } } });
      },
      orbit: (name: string) => {
        const ship = act(name, "orbit", null);
        ship.nav = { ...ship.nav, status: "IN_ORBIT" };
        return Promise.resolve({});
      },
      dock: (name: string) => {
        const ship = act(name, "dock", null);
        ship.nav = { ...ship.nav, status: "DOCKED" };
        return Promise.resolve({});
      },
      refuel: (name: string) => {
        const ship = act(name, "refuel", docked(name) ?? (at(of(name).nav.waypointSymbol).fuel === true ? null : "no FUEL"));
        ship.fuel = { ...ship.fuel, current: ship.fuel.capacity };
        return Promise.resolve({ data: { transaction: { units: 1, totalPrice: 100 } } });
      },
      purchase: (name: string, good: string, units: number) => {
        hold(act(name, `purchase ${String(units)}`, docked(name)), good, units);
        return Promise.resolve({ data: { transaction: { totalPrice: units * 5 } } });
      },
      sell: (name: string, good: string, units: number) => {
        hold(act(name, "sell", docked(name)), good, -units);
        return Promise.resolve({ data: { transaction: { totalPrice: units } } });
      },
      deliverContract: (_id: string, name: string, good: string, units: number) => {
        hold(act(name, "deliver", docked(name)), good, -units);
        offers[0].terms.deliver[0].unitsFulfilled += units;
        return Promise.resolve({});
      },
    });
    return { moves, refused, liveReads: () => liveReads };
  };

  const run = async (ticks: number) => {
    for (let i = 0; i < ticks; i++) {
      await rig.tick();
      rig.clock.advance(61_000);
    }
  };
  const contract = async () =>
    (await rig.pool.query<{ status: string; procurement_market: string }>("SELECT status, procurement_market FROM contract")).rows.at(0);

  /** The way to DEST is 160 from the market: too far for a BURN or STEALTH tank, not for CRUISE over FAR. */
  const long: Place[] = [
    { symbol: HOME, x: 0, fuel: true },
    { symbol: MARKET, x: 5, fuel: true, iron: [5, 3] },
    { symbol: FAR, x: 85, fuel: true },
    { symbol: DEST, x: 165, fuel: true },
  ];

  it.each([
    ["BURN cannot fly the offer", "BURN", 100],
    ["STEALTH cannot fly the offer", "STEALTH", 100],
    ["BURN is stuck", "BURN", 0],
  ])("a first idle ship that %s does not use up the pass", async (_why, mode, fuel) => {
    const places = fuel === 0 ? [...long, { symbol: OTHER, x: 400 }] : long;
    const first = shipAt("A-1", fuel === 0 ? OTHER : HOME, mode, fuel);
    const game = world(places, [first, shipAt("B-2", HOME, "CRUISE")], [offerOf(10)]);
    await rig.arm();
    await rig.tick(2);
    expect(game.moves).toContain("accept C-1");
  });

  it("an offer a BURN ship reaches only at a loss is not declined: the CRUISE ship beside it takes it", async () => {
    const places: Place[] = [
      { symbol: HOME, x: 0, fuel: true },
      { symbol: OTHER, x: 5, fuel: true, iron: [3000, 3] },
      { symbol: DEST, x: 20 },
      { symbol: MARKET, x: 80, fuel: true, iron: [5, 3] },
    ];
    const game = world(places, [shipAt("A-1", HOME, "BURN"), shipAt("B-2", HOME, "CRUISE")], [offerOf(10)]);
    await rig.arm();
    await rig.tick(2);
    expect(game.moves).toContain("accept C-1");
    expect((await contract())?.procurement_market).toBe(MARKET);
  });

  it.each([
    ["is stuck", [{ symbol: HOME, x: 500, fuel: true }, { symbol: MARKET, x: 0, iron: [5, 3] as [number, number], missing: true }, { symbol: DEST, x: 10 }], MARKET, 30],
    ["cannot fly the offer", [...long, { symbol: OTHER, x: 6, missing: true }], HOME, 100],
  ])("a BURN ship that %s reads a market nobody stored once in 60 idle ticks", async (_why, places, from, fuel) => {
    const game = world(places, [shipAt("A-1", from, "BURN", fuel)], [offerOf(10)]);
    await rig.arm();
    await run(60);
    expect(game.liveReads()).toBe(1);
  });

  it.each(["BURN", "STEALTH"])("a %s mining ship sells at the buyer it can go on from", async (mode) => {
    const x = mode === "BURN" ? 45 : 65;
    const places: Place[] = [
      { symbol: HOME, x: 0, fuel: true, iron: [9, 10] },
      { symbol: BELT, x: 20, type: "ASTEROID_FIELD" },
      { symbol: MARKET, x, iron: [90, 100] },
    ];
    const ship = shipAt("A-1", BELT, mode, 60);
    ship.cargo = { units: 10, capacity: 10, inventory: [{ symbol: "IRON_ORE", units: 10 }] };
    const game = world(places, [ship]);
    await rig.arm();
    await rig.seed({ taskKind: "mining", phase: "TRAVEL_TO_MARKET", asteroidWaypoint: BELT, tradeSymbol: "IRON_ORE" }, "A-1");
    await run(5);
    expect(game.moves.find((m) => m.includes("navigate"))).toBe(`A-1 navigate->${HOME} @${BELT}`);
  });

  // 5 of 10 places hold a good nobody buys: two loads, and the second does not fit the tank without FUEL on the way.
  it.each([
    ["BURN", 52],
    ["STEALTH", 26],
  ])("a %s ship with other goods aboard accepts only what it can fly with them", async (mode, fuel) => {
    const places: Place[] = [
      { symbol: HOME, x: 0, fuel: true },
      { symbol: MARKET, x: 5, iron: [5, 3] },
      { symbol: DEST, x: 17 },
      { symbol: FAR, x: 23, fuel: true },
    ];
    const game = world(places, [shipAt("A-1", HOME, mode, fuel, 5, fuel)], [offerOf(10)]);
    await rig.arm();
    await run(3);
    expect(game.moves).not.toContain("accept C-1");
  });

  it.each(["CRUISE", "BURN", "STEALTH", "DRIFT"])("%s: two loads and time for one buys nothing", async (mode) => {
    const places: Place[] = [
      { symbol: HOME, x: 0, fuel: true },
      { symbol: MARKET, x: 100, fuel: true, iron: [5, 3] },
      { symbol: DEST, x: 130, fuel: true },
    ];
    const offer = offerOf(20);
    // One flight of 30 at engine speed 30, and 50 s: enough for one load, not for three flights.
    const flight = { CRUISE: 25, BURN: 12.5, STEALTH: 30, DRIFT: 250 }[mode] ?? 25;
    offer.terms.deadline = new Date(rig.clock.now().getTime() + (Math.round(flight + 15) + 50) * 1000).toISOString();
    const game = world(places, [shipAt("A-1", MARKET, mode)], [offer]);
    await rig.arm();
    for (let i = 0; i < 10; i++) {
      await rig.tick();
      rig.clock.advance(1000);
    }
    expect(game.moves.filter((m) => m.includes("purchase"))).toEqual([]);
    expect(await rig.events("contract_deadline_unreachable")).toHaveLength(1);
  });

  it("the reserve for a BURN ship's assigned contract counts its extra fuel", async () => {
    const places: Place[] = [{ symbol: HOME, x: 0, fuel: true }];
    world(places, [shipAt("A-1", HOME, "BURN")]);
    const contracts = new ContractRepo(rig.pool, rig.clock);
    await contracts.record({
      contractId: "C-1",
      tradeSymbol: "IRON_ORE",
      destinationWaypoint: DEST,
      unitsRequired: 10,
      totalPayment: 20_000,
      status: "assigned",
      expectedProfit: 19_000,
      cycleHours: 1,
      travelDistance: 100,
      procurementMarket: MARKET,
      operatorAccepted: false,
    });
    await rig.arm();
    await rig.seed({ taskKind: "contract", phase: "CONTRACT_TRAVEL_TO_MARKET", contractId: "C-1", tradeSymbol: "IRON_ORE" }, "A-1");
    expect(await contracts.committedSpend([shipAt("A-1", HOME, "CRUISE")], 5)).toBe(1000);
    expect(await contracts.committedSpend([shipAt("A-1", HOME, "BURN")], 5)).toBe(1500);
    expect(await contracts.committedSpend([shipAt("A-1", HOME, "DRIFT")], 5)).toBe(1000);
  });
});
