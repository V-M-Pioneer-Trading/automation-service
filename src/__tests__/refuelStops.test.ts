import { ContractRepo } from "../contractRepo";
import { UpstreamCallError } from "../gameClients";
import { contractOf, DEST, MARKET, Rig, SHIP, SYSTEM } from "../testSupport/pauseHarness";

jest.mock("../gameClients", () => ({
  ...jest.requireActual<object>("../gameClients"),
  createGameClients: () => jest.requireActual<{ delegatingClients: () => unknown }>("../testSupport/pauseHarness").delegatingClients(),
}));

/**
 * meta#457: the planned refuel stops are flown. Real app and scheduler over a game that keeps position and fuel and
 * refuses what the game refuses.
 */

const HOME = "X1-TEST-HOME";
const STOP = "X1-TEST-STOP";
const FAR = "X1-TEST-FAR";
const STEP_MS = 660_000;
const FLIGHT_MS = 600_000;

interface Place {
  symbol: string;
  x: number;
  type?: string;
  fuel?: boolean;
  market?: boolean;
}

const HOME_PLACE: Place = { symbol: HOME, x: 0, fuel: true };
const STOP_PLACE: Place = { symbol: STOP, x: 80, fuel: true };

/** Replaces the rig's game with one that has a map. `moves` is every ship action it accepted, `refused` every one it did not. */
const world = (rig: Rig, places: Place[], fuel = 100) => {
  const { game } = rig;
  const moves: string[] = [];
  const refused: string[] = [];
  const closed = new Set<string>();
  const unread = new Set<string>();
  const at = (symbol: string): Place => {
    const found = places.find((p) => p.symbol === symbol);
    if (found === undefined) throw new Error(`no place ${symbol}`);
    return found;
  };
  game.ship.nav = { systemSymbol: SYSTEM, waypointSymbol: HOME, status: "IN_ORBIT", route: { arrival: rig.clock.now().toISOString() } };
  game.ship.fuel = { current: fuel, capacity: 100 };
  const land = () => {
    if (game.ship.nav.status === "IN_TRANSIT" && rig.clock.now() >= new Date(game.ship.nav.route.arrival)) {
      game.ship.nav = { ...game.ship.nav, status: "IN_ORBIT" };
    }
  };
  const act = (action: string, refusal: string | null): void => {
    land();
    const what = `${action} ${game.ship.nav.waypointSymbol}`;
    const why = game.ship.nav.status === "IN_TRANSIT" ? "in transit" : refusal;
    if (why !== null) {
      refused.push(`${what}: ${why}`);
      throw new UpstreamCallError(`${what}: ${why}`, "rejected");
    }
    moves.push(what);
  };
  const docked = () => (game.ship.nav.status === "DOCKED" ? null : "not docked");
  const goods = [{ symbol: "IRON_ORE", sellPrice: 3, purchasePrice: 5 }];
  const hold = (units: number) => {
    game.ship.cargo = { units, capacity: 10, inventory: units === 0 ? [] : [{ symbol: "IRON_ORE", units }] };
  };
  Object.assign(game.clients, {
    getShips: () => {
      land();
      return Promise.resolve([structuredClone(game.ship)]);
    },
    getSystemWaypoints: () => {
      game.calls.push("getSystemWaypoints");
      return Promise.resolve(
        places.map((p) => ({
          symbol: p.symbol,
          type: p.type ?? "PLANET",
          x: p.x,
          y: 0,
          traits: p.market === true || p.fuel === true ? [{ symbol: "MARKETPLACE" }] : [],
        }))
      );
    },
    getStoredMarket: (waypoint: string) => {
      game.calls.push("getStoredMarket");
      if (unread.has(waypoint)) return Promise.reject(new UpstreamCallError("stored market unread", "unavailable"));
      return Promise.resolve({ symbol: waypoint, exchange: at(waypoint).fuel === true ? [{ symbol: "FUEL" }] : [], tradeGoods: goods });
    },
    getMarket: (waypoint: string) => {
      game.calls.push("getMarket");
      return Promise.resolve({ symbol: waypoint, tradeGoods: goods });
    },
    navigate: (_ship: string, to: string) => {
      land();
      const from = at(game.ship.nav.waypointSymbol);
      const cost = Math.max(1, Math.round(Math.abs(at(to).x - from.x)));
      const why =
        game.ship.nav.status !== "IN_ORBIT" ? "not in orbit" : cost > game.ship.fuel.current ? "fuel" : closed.has(to) ? "closed" : null;
      act(`navigate->${to} from`, why);
      game.ship.fuel = { current: game.ship.fuel.current - cost, capacity: 100 };
      const departureTime = rig.clock.now().toISOString();
      const arrival = new Date(rig.clock.now().getTime() + FLIGHT_MS).toISOString();
      const route = { departureTime, arrival, origin: { symbol: from.symbol, x: from.x, y: 0 }, destination: { symbol: to, x: at(to).x, y: 0 } };
      game.ship.nav = { ...game.ship.nav, waypointSymbol: to, status: "IN_TRANSIT", route };
      return Promise.resolve({ data: { nav: { status: "IN_TRANSIT", route }, fuel: { consumed: { amount: cost } } } });
    },
    orbit: () => {
      act("orbit", null);
      game.ship.nav = { ...game.ship.nav, status: "IN_ORBIT" };
      return Promise.resolve({});
    },
    dock: () => {
      act("dock", null);
      game.ship.nav = { ...game.ship.nav, status: "DOCKED" };
      return Promise.resolve({});
    },
    refuel: () => {
      act("refuel", docked() ?? (at(game.ship.nav.waypointSymbol).fuel === true ? null : "no FUEL sold"));
      game.ship.fuel = { current: 100, capacity: 100 };
      return Promise.resolve({ data: { transaction: { units: 1, totalPrice: 100 } } });
    },
    purchase: (_ship: string, _good: string, units: number) => {
      act("purchase", docked() ?? (game.ship.nav.waypointSymbol === MARKET ? null : "not sold here"));
      hold(game.ship.cargo.units + units);
      return Promise.resolve({ data: { transaction: { totalPrice: units * 5 } } });
    },
    deliverContract: (_contract: string, _ship: string, _good: string, units: number) => {
      act("deliver", docked() ?? (game.ship.nav.waypointSymbol === DEST ? null : "not the delivery point"));
      hold(game.ship.cargo.units - units);
      return Promise.resolve({});
    },
  });
  return { moves, refused, closed, unread };
};

describe("planned refuel stops are flown (meta#457)", () => {
  const rig = new Rig();
  beforeAll(() => rig.start());
  afterAll(() => rig.stop());
  beforeEach(() => rig.reset());
  afterEach(() => rig.close());

  /** Ticks, each past a flight's arrival, until `done` or 40 ticks. */
  const fly = async (done: () => boolean | Promise<boolean>): Promise<void> => {
    for (let i = 0; i < 40 && !(await done()); i++) {
      await rig.tick();
      rig.clock.advance(STEP_MS);
    }
  };
  const scoutTo = async (target: string) => {
    await rig.arm();
    await rig.seed({ taskKind: "scout", phase: "SCOUT_TRAVEL", asteroidWaypoint: target });
  };
  const idle = async () => (await rig.one()).asteroidWaypoint === null && (await rig.one()).contractId === null;

  const STOP_AND_ON = [`navigate->${STOP} from ${HOME}`, `dock ${STOP}`, `refuel ${STOP}`, `orbit ${STOP}`];

  it("scouts a market further than one tank through the refuel point in between", async () => {
    const game = world(rig, [HOME_PLACE, STOP_PLACE, { symbol: FAR, x: 150, market: true }]);
    await scoutTo(FAR);
    await fly(idle);
    expect(game.refused).toEqual([]);
    expect(game.moves).toEqual([...STOP_AND_ON, `navigate->${FAR} from ${STOP}`, `dock ${FAR}`]);
  });

  it("buys and delivers the contract whose delivery leg needs a stop, once", async () => {
    const game = world(rig, [HOME_PLACE, STOP_PLACE, { symbol: MARKET, x: 90, market: true }, { symbol: DEST, x: 150 }]);
    rig.game.offered = [{ ...contractOf("C-1"), accepted: true }];
    await new ContractRepo(rig.pool, rig.clock).record({
      contractId: "C-1",
      tradeSymbol: "IRON_ORE",
      destinationWaypoint: DEST,
      unitsRequired: 2,
      totalPayment: 20_000,
      status: "accepted",
      expectedProfit: 15_000,
      cycleHours: 1,
      travelDistance: 150,
      procurementMarket: MARKET,
      operatorAccepted: false,
    });
    await rig.arm();
    await fly(async () => (await rig.events("contract_fulfilled")).length > 0);
    expect(game.refused).toEqual([]);
    expect(game.moves).toEqual([
      `navigate->${MARKET} from ${HOME}`,
      `dock ${MARKET}`,
      `purchase ${MARKET}`,
      `orbit ${MARKET}`,
      `navigate->${STOP} from ${MARKET}`,
      `dock ${STOP}`,
      `refuel ${STOP}`,
      `orbit ${STOP}`,
      `navigate->${DEST} from ${STOP}`,
      `dock ${DEST}`,
      `deliver ${DEST}`,
    ]);
    expect(await rig.events("contract_fulfilled")).toHaveLength(1);
  });

  it("refuels a part-full ship at a refuel point before a trip the fuel aboard does not cover", async () => {
    const game = world(rig, [HOME_PLACE, { symbol: FAR, x: 80, market: true }], 30);
    await scoutTo(FAR);
    await fly(idle);
    expect(game.refused).toEqual([]);
    expect(game.moves).toEqual([`dock ${HOME}`, `refuel ${HOME}`, `orbit ${HOME}`, `navigate->${FAR} from ${HOME}`, `dock ${FAR}`]);
  });

  it("does not give a ship a target again after abandoning it on refusals", async () => {
    const field = "X1-TEST-BELT";
    const game = world(rig, [HOME_PLACE, { symbol: field, x: 30, type: "ASTEROID_FIELD" }]);
    game.closed.add(field);
    await rig.arm();
    await fly(async () => (await rig.events("mining_task_failed")).length > 0);
    await rig.tick(3);
    expect(await rig.events("mining_task_failed")).toHaveLength(1);
    expect((await rig.one(SHIP)).asteroidWaypoint).toBeNull();
  });
});
