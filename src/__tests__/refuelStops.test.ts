import request from "supertest";
import { ContractRepo } from "../contractRepo";
import { UpstreamCallError } from "../gameClients";
import { bearer } from "../testSupport/authTokens";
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
/** FUEL beyond a target, so a ship there can leave again (meta#456). */
const beyond = (x: number): Place => ({ symbol: "X1-TEST-BEYOND", x, fuel: true });

/** Replaces the rig's game with one that has a map. `moves` is every ship action it accepted, `refused` every one it did not. */
const world = (rig: Rig, places: Place[], fuel = 100) => {
  const { game } = rig;
  const moves: string[] = [];
  const refused: string[] = [];
  const closed = new Set<string>();
  const unread = new Set<string>();
  /** Marketplaces without a stored row. */
  const missing = new Set<string>();
  /**
   * Set `missNext` to have the stored copy miss the next navigate answer. A later action repairs only what
   * agent-service applies from its answer: navigate the `nav` and fuel, dock and orbit the `nav`, a refuel the fuel, a purchase or deliver the cargo.
   */
  const copy: { missNext: boolean; stale: typeof game.ship | null } = { missNext: false, stale: null };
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
  const repair = (part: "nav" | "fuel" | "cargo") => {
    if (copy.stale !== null) copy.stale = { ...copy.stale, [part]: structuredClone(game.ship[part]) };
  };
  const docked = () => (game.ship.nav.status === "DOCKED" ? null : "not docked");
  const goods = [{ symbol: "IRON_ORE", sellPrice: 3, purchasePrice: 5 }];
  const hold = (units: number) => {
    game.ship.cargo = { units, capacity: 10, inventory: units === 0 ? [] : [{ symbol: "IRON_ORE", units }] };
  };
  Object.assign(game.clients, {
    getShips: () => {
      land();
      return Promise.resolve([structuredClone(copy.stale ?? game.ship)]);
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
    getStoredMarkets: async () => {
      game.calls.push("getStoredMarkets");
      if (unread.size > 0) throw new UpstreamCallError("stored markets unread", "unavailable");
      const marketplaces = places.filter((p) => p.market === true || p.fuel === true);
      const rows = await Promise.all(marketplaces.map((p) => row(p.symbol)));
      return rows.filter((market) => market !== null);
    },
    getStoredMarket: (waypoint: string) => {
      game.calls.push("getStoredMarket");
      return row(waypoint);
    },
  });
  /** The stored market of a waypoint, as both reads show it. */
  function row(waypoint: string) {
      if (unread.has(waypoint)) return Promise.reject(new UpstreamCallError("stored market unread", "unavailable"));
      if (missing.has(waypoint)) return Promise.resolve(null);
      return Promise.resolve({ symbol: waypoint, exchange: at(waypoint).fuel === true ? [{ symbol: "FUEL" }] : [], tradeGoods: goods });
  }
  Object.assign(game.clients, {
    getFreshMarket: (waypoint: string) => {
      game.calls.push("getFreshMarket");
      return Promise.resolve({ symbol: waypoint, exchange: at(waypoint).fuel === true ? [{ symbol: "FUEL" }] : [], tradeGoods: goods });
    },
    navigate: (_ship: string, to: string) => {
      land();
      const from = at(game.ship.nav.waypointSymbol);
      const mode = game.ship.nav.flightMode ?? "CRUISE";
      const length = Math.max(1, Math.round(Math.abs(at(to).x - from.x)));
      const cost = mode === "BURN" ? 2 * length : mode === "DRIFT" ? 1 : length;
      const why =
        game.ship.nav.status !== "IN_ORBIT" ? "not in orbit" : cost > game.ship.fuel.current ? "fuel" : closed.has(to) ? "closed" : null;
      const before = structuredClone(game.ship);
      act(`navigate->${to} from`, why);
      const missed = copy.missNext;
      if (missed) {
        copy.missNext = false;
        copy.stale = before;
      }
      game.ship.fuel = { current: game.ship.fuel.current - cost, capacity: 100 };
      const departureTime = rig.clock.now().toISOString();
      const arrival = new Date(rig.clock.now().getTime() + FLIGHT_MS).toISOString();
      const route = { departureTime, arrival, origin: { symbol: from.symbol, x: from.x, y: 0 }, destination: { symbol: to, x: at(to).x, y: 0 } };
      game.ship.nav = { ...game.ship.nav, waypointSymbol: to, status: "IN_TRANSIT", route };
      // A navigate answer the copy does get writes both.
      if (!missed) {
        repair("nav");
        repair("fuel");
      }
      return Promise.resolve({ data: { nav: { status: "IN_TRANSIT", route }, fuel: { consumed: { amount: cost } } } });
    },
    orbit: () => {
      act("orbit", null);
      game.ship.nav = { ...game.ship.nav, status: "IN_ORBIT" };
      repair("nav");
      return Promise.resolve({});
    },
    dock: () => {
      act("dock", null);
      game.ship.nav = { ...game.ship.nav, status: "DOCKED" };
      repair("nav");
      return Promise.resolve({});
    },
    refuel: () => {
      act("refuel", docked() ?? (at(game.ship.nav.waypointSymbol).fuel === true ? null : "no FUEL sold"));
      game.ship.fuel = { current: 100, capacity: 100 };
      repair("fuel");
      return Promise.resolve({ data: { transaction: { units: 1, totalPrice: 100 } } });
    },
    purchase: (_ship: string, _good: string, units: number) => {
      act("purchase", docked() ?? (game.ship.nav.waypointSymbol === MARKET ? null : "not sold here"));
      hold(game.ship.cargo.units + units);
      repair("cargo");
      return Promise.resolve({ data: { transaction: { totalPrice: units * 5 } } });
    },
    deliverContract: (_contract: string, _ship: string, _good: string, units: number) => {
      act("deliver", docked() ?? (game.ship.nav.waypointSymbol === DEST ? null : "not the delivery point"));
      hold(game.ship.cargo.units - units);
      repair("cargo");
      return Promise.resolve({});
    },
  });
  return { moves, refused, closed, unread, missing, copy };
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
    const game = world(rig, [HOME_PLACE, STOP_PLACE, { symbol: FAR, x: 150, market: true }, beyond(160)]);
    await scoutTo(FAR);
    await fly(idle);
    expect(game.refused).toEqual([]);
    expect(game.moves).toEqual([...STOP_AND_ON, `navigate->${FAR} from ${STOP}`, `dock ${FAR}`]);
  });

  it("buys and delivers the contract whose delivery leg needs a stop, once", async () => {
    const game = world(rig, [HOME_PLACE, STOP_PLACE, { symbol: MARKET, x: 90, market: true }, { symbol: DEST, x: 150 }, beyond(160)]);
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
    const game = world(rig, [HOME_PLACE, { symbol: FAR, x: 80, market: true }, beyond(90)], 30);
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

  const contractWorld = async (fuel = 100) => {
    const game = world(rig, [HOME_PLACE, STOP_PLACE, { symbol: MARKET, x: 90, market: true }, { symbol: DEST, x: 150 }, beyond(160)], fuel);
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
    return game;
  };

  it("keeps the travel phase on landing at a stop, and flies a chain of two stops to the target", async () => {
    const second = "X1-TEST-STOP2";
    const game = world(rig, [HOME_PLACE, STOP_PLACE, { symbol: second, x: 160, fuel: true }, { symbol: FAR, x: 240, market: true }, beyond(250)]);
    await scoutTo(FAR);
    await rig.tick(); // navigate to the first stop
    rig.clock.advance(STEP_MS);
    await rig.tick(); // the wait resolves there
    expect(await rig.one()).toMatchObject({ phase: "SCOUT_TRAVEL", waitingUntil: null });
    expect((await rig.events("scout_wait_resolved"))[0].detail).toMatchObject({ from: "SCOUT_TRAVEL", to: "SCOUT_TRAVEL" });
    await fly(idle);
    expect(game.refused).toEqual([]);
    expect(game.moves.filter((m) => m.startsWith("navigate"))).toEqual([
      `navigate->${STOP} from ${HOME}`,
      `navigate->${second} from ${STOP}`,
      `navigate->${FAR} from ${second}`,
    ]);
    const flights = await rig.pool.query<{ destination_waypoint: string }>("SELECT destination_waypoint FROM flight_observation ORDER BY id");
    expect(flights.rows.map((r) => r.destination_waypoint)).toEqual([STOP, second, FAR]);
    const navigations = (await rig.events("scout_navigate")).map((e) => e.detail).reverse();
    expect(navigations.map((d) => [d.destination, d.finalDestination])).toEqual([
      [STOP, FAR],
      [second, FAR],
      [FAR, undefined],
    ]);
  });

  it("reaches an asteroid field over a stop, counts both hops as the cycle's distance, and refuels once", async () => {
    const field = "X1-TEST-BELT";
    const game = world(rig, [HOME_PLACE, STOP_PLACE, { symbol: field, x: 150, type: "ASTEROID_FIELD" }, beyond(160)]);
    await rig.arm();
    await fly(async () => (await rig.events("mining_survey")).length > 0);
    expect(game.refused).toEqual([]);
    expect(game.moves).toEqual([...STOP_AND_ON, `navigate->${field} from ${STOP}`]);
    expect((await rig.tasks().get(SHIP))?.cycleTravelDistance).toBe(150);
    expect(await rig.events("mining_refuel")).toHaveLength(1);
  });

  it("after Pause during a hop lands at the stop and stays until Resume; abort and re-arm go on to the same target", async () => {
    const game = world(rig, [HOME_PLACE, STOP_PLACE, { symbol: FAR, x: 150, market: true }, beyond(160)]);
    await scoutTo(FAR);
    await rig.tick();
    await rig.pause();
    expect((await rig.one()).pauseState).toBe("finishing");
    rig.clock.advance(STEP_MS);
    await rig.tick(3);
    expect((await rig.one()).pauseState).toBe("waiting");
    expect(game.moves).toEqual([`navigate->${STOP} from ${HOME}`]);

    await rig.abort();
    await rig.arm();
    await fly(idle);
    expect(game.refused).toEqual([]);
    expect(game.moves).toEqual([...STOP_AND_ON, `navigate->${FAR} from ${STOP}`, `dock ${FAR}`]);
  });

  it("reads one stored waypoint list and no market for a flight the fuel aboard covers", async () => {
    world(rig, [HOME_PLACE, { symbol: FAR, x: 80, market: true }]);
    await scoutTo(FAR);
    rig.game.calls.length = 0;
    await rig.tick();
    expect(rig.game.calls.filter((c) => c === "getSystemWaypoints")).toHaveLength(1);
    // meta#456: the exit is not known without the marketplaces' stored rows, one read (meta#480); still no market read of the game.
    expect(rig.game.calls.filter((c) => c === "getStoredMarkets")).toHaveLength(1);
    expect(rig.game.calls).not.toContain("getFreshMarket");
  });

  it("flies straight in a flight mode other than CRUISE, over no refuel stop", async () => {
    const game = world(rig, [HOME_PLACE, STOP_PLACE, { symbol: FAR, x: 90, market: true }]);
    rig.game.ship.nav = { ...rig.game.ship.nav, flightMode: "DRIFT" };
    await scoutTo(FAR);
    rig.game.calls.length = 0;
    await rig.tick();
    expect(game.moves).toEqual([`navigate->${FAR} from ${HOME}`]);
    // meta#545: the waypoints are read in every mode, for the refuel before departure and the way out.
    expect(rig.game.calls).not.toContain("getFreshMarket");
  });

  it("flies a sell leg of 62.4 on 62 fuel, the way the game charges it", async () => {
    const game = world(rig, [{ symbol: HOME, x: 0 }, { symbol: MARKET, x: 62.4, market: true }], 62);
    await rig.arm();
    await rig.seed({ phase: "TRAVEL_TO_MARKET", asteroidWaypoint: HOME, marketWaypoint: MARKET, tradeSymbol: "IRON_ORE" });
    await rig.tick();
    expect(game.moves).toEqual([`navigate->${MARKET} from ${HOME}`]);
  });

  it("blames an unreadable market row, not the target, when it leaves no route from a stop", async () => {
    const game = world(rig, [HOME_PLACE, STOP_PLACE, { symbol: FAR, x: 150, market: true }, beyond(160)]);
    await scoutTo(FAR);
    await rig.tick();
    game.unread.add(STOP);
    rig.clock.advance(STEP_MS);
    await rig.tick(4); // wait, then failing steps
    expect(await rig.tasks().get(SHIP)).toMatchObject({ failureCount: 0, unrelatedFailureCount: 3 });
    game.unread.clear();
    await fly(idle);
    expect(game.refused).toEqual([]);
    expect(game.moves).toContain(`dock ${FAR}`);
  });

  it("spends the unrelated budget, and buys nothing, when a failed row read hides the delivery route", async () => {
    const game = await contractWorld();
    await fly(() => rig.game.ship.nav.waypointSymbol === MARKET && rig.game.ship.nav.status === "DOCKED");
    game.unread.add(STOP);
    await rig.tick(2);
    expect(game.moves).not.toContain(`purchase ${MARKET}`);
    expect(await rig.tasks().get(SHIP)).toMatchObject({ failureCount: 0, unrelatedFailureCount: 2 });
  });

  it("delivers at the target although the stored copy missed a hop's navigate answer", async () => {
    const game = await contractWorld();
    await fly(() => game.moves.includes(`orbit ${MARKET}`));
    game.copy.missNext = true;
    await fly(async () => (await rig.events("contract_fulfilled")).length > 0);
    expect(game.refused).toEqual([]);
    expect(game.moves.slice(-3)).toEqual([`navigate->${DEST} from ${STOP}`, `dock ${DEST}`, `deliver ${DEST}`]);
    expect((await rig.events("contract_not_at_target")).map((e) => e.detail)).toMatchObject([{ waypoint: STOP, target: DEST }]);
  });

  it("advances as before when the copy missed the answer of a direct flight", async () => {
    const game = world(rig, [HOME_PLACE, { symbol: FAR, x: 80, market: true }, beyond(90)]);
    game.copy.missNext = true;
    await scoutTo(FAR);
    await rig.tick();
    rig.clock.advance(STEP_MS);
    await rig.tick();
    expect((await rig.one()).phase).toBe("SCOUT_REFRESH");
  });

  describe("a target abandoned on refusals", () => {
    const near = "X1-TEST-BELT";
    const other = "X1-TEST-BELT2";
    const fields = [HOME_PLACE, { symbol: near, x: 30, type: "ASTEROID_FIELD" }];

    const abandon = async (places: Place[]) => {
      const game = world(rig, places);
      game.closed.add(near);
      await rig.arm();
      await fly(async () => (await rig.events("mining_task_failed")).length > 0);
      return game;
    };

    it("leaves the ship other work", async () => {
      await abandon([...fields, { symbol: other, x: 60, type: "ASTEROID_FIELD" }, beyond(70)]);
      await rig.tick();
      expect((await rig.one()).asteroidWaypoint).toBe(other);
    });

    it("is offered again after an hour", async () => {
      await abandon(fields);
      rig.clock.advance(2_800_000); // 58 min after the refusal, which is a step old already
      await rig.tick(2);
      expect((await rig.one()).asteroidWaypoint).toBeNull();
      rig.clock.advance(200_000);
      await rig.tick(2);
      expect((await rig.one()).asteroidWaypoint).toBe(near);
    });

    it("holds nothing for another ship", async () => {
      await abandon(fields);
      rig.game.ship.symbol = "MINING-2";
      await rig.tick(2);
      expect((await rig.one("MINING-2")).asteroidWaypoint).toBe(near);
    });
  });

  const recordContract = (status: "accepted" | "assigned") =>
    new ContractRepo(rig.pool, rig.clock).record({
      contractId: "C-1",
      tradeSymbol: "IRON_ORE",
      destinationWaypoint: DEST,
      unitsRequired: 2,
      totalPayment: 20_000,
      status,
      expectedProfit: 15_000,
      cycleHours: 1,
      travelDistance: 150,
      procurementMarket: MARKET,
      operatorAccepted: false,
    });

  it("buys nothing on a ship in BURN when only a route over stops reaches the delivery point", async () => {
    const places = [{ symbol: MARKET, x: 0, market: true }, { symbol: STOP, x: 10, fuel: true }, { symbol: DEST, x: 60 }];
    const game = world(rig, [HOME_PLACE, ...places], 20);
    rig.game.ship.nav = { ...rig.game.ship.nav, waypointSymbol: MARKET, flightMode: "BURN" };
    rig.game.offered = [{ ...contractOf("C-1"), accepted: true }];
    await recordContract("accepted");
    await rig.arm();
    await fly(async () => (await rig.events("mining_task_failed")).length > 0);
    expect(game.moves).not.toContain(`purchase ${MARKET}`);
    expect(game.refused).toEqual([]);
  });

  describe("a stored copy that missed the answer of a hop", () => {
    /** MARKET and STOP sell FUEL, and DEST is two hops from the market. */
    const places = [{ symbol: MARKET, x: 0, fuel: true }, STOP_PLACE, { symbol: DEST, x: 150 }, beyond(160)];
    const start = async (waypointSymbol: string) => {
      const game = world(rig, places);
      rig.game.ship.nav = { ...rig.game.ship.nav, waypointSymbol };
      rig.game.offered = [{ ...contractOf("C-1"), accepted: true }];
      await recordContract("accepted");
      await rig.arm();
      return game;
    };

    it("refuels at the stop although the copy still shows the fuel from before the hop, and delivers", async () => {
      const game = await start(MARKET);
      await fly(() => game.moves.includes(`orbit ${MARKET}`));
      game.copy.missNext = true;
      await fly(async () => (await rig.events("contract_fulfilled")).length > 0);
      expect(game.refused).toEqual([]);
    });

    it("refuels at the stop on the way to the market too", async () => {
      const game = await start(DEST);
      game.copy.missNext = true;
      await fly(async () => (await rig.events("contract_fulfilled")).length > 0);
      expect(game.refused).toEqual([]);
    });

    it("goes on to the target when the game refuses the refuel at the stop", async () => {
      const game = await start(MARKET);
      await fly(() => game.moves.includes(`orbit ${MARKET}`));
      game.copy.missNext = true;
      await fly(() => rig.game.ship.nav.waypointSymbol === STOP && rig.game.ship.nav.status === "DOCKED");
      rig.game.clients.refuel = () => {
        rig.game.ship.fuel = { current: 100, capacity: 100 };
        game.copy.stale = null;
        return Promise.reject(new UpstreamCallError("tank is full", "rejected"));
      };
      await rig.tick();
      expect((await rig.one()).phase).toBe("CONTRACT_TRAVEL_TO_DESTINATION");
      expect(await rig.events("mining_tick_error")).toHaveLength(0);
    });

    it("refuels no ship without a tank that finds itself at the wrong waypoint", async () => {
      const game = world(rig, [HOME_PLACE, { symbol: FAR, x: 10, market: true }]);
      rig.game.ship.fuel = { current: 0, capacity: 0 };
      await rig.arm();
      await rig.seed({ taskKind: "scout", phase: "SCOUT_REFRESH", asteroidWaypoint: FAR });
      await rig.tick(2);
      expect(game.moves).toEqual([`dock ${HOME}`]);
      expect((await rig.one()).phase).toBe("SCOUT_TRAVEL");
    });

    it("sends a scout on to its market instead of reading it from the stop", async () => {
      const game = world(rig, [HOME_PLACE, STOP_PLACE, { symbol: FAR, x: 150, market: true }, beyond(160)]);
      game.copy.missNext = true;
      await scoutTo(FAR);
      await fly(idle);
      expect(game.refused).toEqual([]);
      expect(game.moves.slice(-2)).toEqual([`navigate->${FAR} from ${STOP}`, `dock ${FAR}`]);
      expect(await rig.events("scout_market_refresh")).toHaveLength(1);
    });
  });

  describe("a step with nothing left to do at its waypoint, out of reach of it", () => {
    it("completes the mining cycle once the hold is empty", async () => {
      world(rig, [HOME_PLACE, { symbol: MARKET, x: 500, market: true }]);
      await rig.arm();
      await rig.seed({ phase: "SELL", asteroidWaypoint: HOME, marketWaypoint: MARKET });
      await rig.tick(2); // dock, then the cycle
      expect(await rig.events("mining_cycle_complete")).toHaveLength(1);
    });

    it("goes back to the market from a delivery with none of the good aboard", async () => {
      world(rig, [HOME_PLACE, { symbol: MARKET, x: 10, market: true }, { symbol: DEST, x: 500 }]);
      await recordContract("assigned");
      await rig.arm();
      await rig.seed({
        taskKind: "contract",
        phase: "CONTRACT_DELIVER",
        contractId: "C-1",
        tradeSymbol: "IRON_ORE",
        marketWaypoint: MARKET,
        destinationWaypoint: DEST,
      });
      await rig.tick(2);
      expect(await rig.events("contract_deliver_skipped")).toHaveLength(1);
    });
  });

  // meta#465: a hold of 10 and 20 units owed is two trips.
  describe("a contract of several trips", () => {
    const record = async (status: "accepted" | "assigned", unitsRequired = 20) => {
      // The game owes what the row does: discovery lowers a row that says more.
      const game = contractOf("C-1");
      const deliver = game.terms.deliver.map((d) => ({ ...d, unitsRequired }));
      rig.game.offered = [{ ...game, terms: { ...game.terms, deliver }, accepted: true }];
      await new ContractRepo(rig.pool, rig.clock).record({
        contractId: "C-1",
        tradeSymbol: "IRON_ORE",
        destinationWaypoint: DEST,
        unitsRequired,
        totalPayment: 20_000,
        status,
        expectedProfit: 15_000,
        cycleHours: 1,
        travelDistance: 40,
        procurementMarket: MARKET,
        operatorAccepted: false,
      });
    };
    const task = (phase: "CONTRACT_TRAVEL_TO_MARKET" | "CONTRACT_TRAVEL_TO_DESTINATION") =>
      rig.seed({ taskKind: "contract", phase, contractId: "C-1", tradeSymbol: "IRON_ORE", marketWaypoint: MARKET, destinationWaypoint: DEST });
    const places = (dest: number) => [HOME_PLACE, { symbol: MARKET, x: 10, market: true }, { symbol: DEST, x: dest }];
    const fulfilled = async () => (await rig.events("contract_fulfilled")).length > 0;

    it("refuels before it leaves for what the later trip needs, and finishes both", async () => {
      // 10 to the market, three legs of 25 and 10 on to FUEL (meta#456): 95. One trip alone is 45, the fuel aboard 80.
      const game = world(rig, [...places(35), beyond(45)], 80);
      await record("accepted");
      await rig.arm();
      await fly(fulfilled);
      expect(game.refused).toEqual([]);
      expect(game.moves.slice(0, 4)).toEqual([`dock ${HOME}`, `refuel ${HOME}`, `orbit ${HOME}`, `navigate->${MARKET} from ${HOME}`]);
      expect(game.moves.filter((m) => m === `deliver ${DEST}`)).toHaveLength(2);
    });

    it("plans a trip for every load when some of the good is already aboard", async () => {
      // 45 to the market and three legs of 10: 75. One load too few would be 55, and 60 is aboard.
      const game = world(rig, [HOME_PLACE, { symbol: MARKET, x: 45, market: true }, { symbol: DEST, x: 55 }], 60);
      await record("assigned", 15);
      rig.game.ship.cargo = { units: 5, capacity: 10, inventory: [{ symbol: "IRON_ORE", units: 5 }] };
      await rig.arm();
      await task("CONTRACT_TRAVEL_TO_MARKET");
      await fly(fulfilled);
      expect(game.refused).toEqual([]);
      expect(game.moves.slice(0, 3)).toEqual([`dock ${HOME}`, `refuel ${HOME}`, `orbit ${HOME}`]);
      expect(game.moves.filter((m) => m === `deliver ${DEST}`)).toHaveLength(2);
    });

    it("still delivers what it carries when the later trip cannot be flown", async () => {
      // 10 to the market and 55 to the delivery point leave 35: too little to come back, even over the ship's start.
      const game = world(rig, places(65));
      await record("assigned");
      await rig.arm();
      await task("CONTRACT_TRAVEL_TO_MARKET");
      await fly(async () => (await rig.events("contract_deliver")).length > 0);
      expect(game.refused).toEqual([]);
      expect(game.moves).toContain(`deliver ${DEST}`);
    });

    it("makes no refuel on the last delivery leg from a part-full stop", async () => {
      const game = world(rig, [...places(40), beyond(45)], 50);
      await record("assigned", 10);
      rig.game.ship.cargo = { units: 10, capacity: 10, inventory: [{ symbol: "IRON_ORE", units: 10 }] };
      await rig.arm();
      await task("CONTRACT_TRAVEL_TO_DESTINATION");
      await fly(fulfilled);
      expect(game.moves).toEqual([`navigate->${DEST} from ${HOME}`, `dock ${DEST}`, `deliver ${DEST}`]);
    });
  });
});

describe("only targets a ship can leave (meta#456)", () => {
  const rig = new Rig();
  beforeAll(() => rig.start());
  afterAll(() => rig.stop());
  beforeEach(() => rig.reset());
  afterEach(() => rig.close());

  const BELT = "X1-TEST-BELT";
  const EXIT = "X1-TEST-EXIT";
  const AWAY = "X1-TEST-AWAY";
  const ticks = async (n: number) => {
    for (let i = 0; i < n; i++) {
      await rig.tick();
      rig.clock.advance(STEP_MS);
    }
  };

  it("does not send a ship to a field it cannot leave again", async () => {
    const game = world(rig, [HOME_PLACE, { symbol: BELT, x: 90, type: "ASTEROID_FIELD" }]);
    await rig.arm();
    await ticks(12);
    expect(game.moves.filter((m) => m.startsWith("navigate"))).toEqual([]);
    expect(game.refused).toEqual([]);
  });

  it("does not send a ship to scout a market it cannot leave again", async () => {
    const game = world(rig, [{ symbol: AWAY, x: 0 }, { symbol: FAR, x: 90, market: true }]);
    rig.game.ship.nav.waypointSymbol = AWAY;
    await rig.pool.query("UPDATE knob SET value = 5000 WHERE name = 'scout.creditsPerRefresh'");
    await rig.arm();
    await ticks(12);
    expect(game.moves.filter((m) => m.startsWith("navigate"))).toEqual([]);
    expect(game.refused).toEqual([]);
  });

  it("refuels at a refuel point before a flight that would leave it unable to go on", async () => {
    const game = world(rig, [HOME_PLACE, { symbol: FAR, x: 50, market: true }, { symbol: EXIT, x: 70, fuel: true }], 60);
    await rig.arm();
    await rig.seed({ taskKind: "scout", phase: "SCOUT_TRAVEL", asteroidWaypoint: FAR });
    await ticks(4);
    expect(game.refused).toEqual([]);
    expect(game.moves.slice(0, 4)).toEqual([`dock ${HOME}`, `refuel ${HOME}`, `orbit ${HOME}`, `navigate->${FAR} from ${HOME}`]);
  });

  it("sells the ore aboard instead of flying back to a field it cannot leave", async () => {
    const game = world(rig, [HOME_PLACE, { symbol: AWAY, x: 30 }, { symbol: BELT, x: 60, type: "ASTEROID_FIELD" }], 35);
    rig.game.ship.nav.waypointSymbol = AWAY;
    rig.game.ship.cargo = { units: 3, capacity: 10, inventory: [{ symbol: "IRON_ORE", units: 3 }] };
    await rig.arm();
    await rig.seed({ taskKind: "mining", phase: "TRAVEL_TO_ASTEROID", asteroidWaypoint: BELT, tradeSymbol: "IRON_ORE" });
    await ticks(6);
    expect(game.refused).toEqual([]);
    expect(game.moves.filter((m) => m.startsWith("navigate"))).toEqual([`navigate->${HOME} from ${AWAY}`]);
  });

  const ore = (units: number) => {
    rig.game.ship.cargo = { units, capacity: 10, inventory: units === 0 ? [] : [{ symbol: "IRON_ORE", units }] };
  };

  it("offers scouting with no stored market row, taking a market nobody read for an exit", async () => {
    const game = world(rig, [{ symbol: AWAY, x: 0 }, { symbol: FAR, x: 90, market: true }]);
    rig.game.ship.nav.waypointSymbol = AWAY;
    game.missing.add(FAR);
    await rig.pool.query("UPDATE knob SET value = 5000 WHERE name = 'scout.creditsPerRefresh'");
    await rig.arm();
    await ticks(1);
    expect((await rig.one()).asteroidWaypoint).toBe(FAR);
  });

  it("drops the mark of ore removed by hand, so the field it cannot leave is a counted failure", async () => {
    const game = world(rig, [HOME_PLACE, { symbol: AWAY, x: 30 }, { symbol: BELT, x: 60, type: "ASTEROID_FIELD" }], 35);
    rig.game.ship.nav.waypointSymbol = AWAY;
    await rig.arm();
    await rig.seed({ taskKind: "mining", phase: "TRAVEL_TO_ASTEROID", asteroidWaypoint: BELT, tradeSymbol: "IRON_ORE" });
    await ticks(8);
    expect(await rig.events("mining_no_way_out")).toHaveLength(1);
    expect(await rig.events("mining_task_failed")).toHaveLength(1);
    expect(game.refused).toEqual([]);
    expect(game.moves).toEqual([]);
  });

  /** `buyers` are the markets that list the ore; all of them do where it is left out. */
  const selling = async (places: Place[], fuel: number, buyers?: string[]) => {
    const game = world(rig, places, fuel);
    if (buyers !== undefined) {
      const stored = rig.game.clients.getStoredMarkets;
      rig.game.clients.getStoredMarkets = async (system) =>
        (await stored(system)).map((row) => (buyers.includes(row.symbol) ? row : { ...row, tradeGoods: [] }));
    }
    ore(3);
    await rig.arm();
    await rig.seed({ taskKind: "mining", phase: "TRAVEL_TO_MARKET", asteroidWaypoint: BELT, tradeSymbol: "IRON_ORE" });
    await ticks(14);
    expect(game.refused).toEqual([]);
    return game;
  };

  it("flies to a buyer over refuel stops when none is in one flight", async () => {
    const stop = { symbol: EXIT, x: 50, fuel: true };
    const game = await selling([{ symbol: HOME, x: 0 }, stop, { symbol: FAR, x: 130, market: true }], 60, [FAR]);
    expect(game.moves).toContain(`navigate->${FAR} from ${EXIT}`);
  });

  it("sells to a buyer it can leave over a nearer one it cannot", async () => {
    // TRAP is one flight of 90 on a tank of 100, with no FUEL near; NEAR sells FUEL.
    const places = [HOME_PLACE, { symbol: "X1-TEST-TRAP", x: 90, market: true }, { symbol: EXIT, x: -20, fuel: true }];
    await selling(places, 100);
    expect((await rig.events("mining_market_selected"))[0].detail).toMatchObject({ market: HOME });
  });

  it("reports once, with no game call, a ship that stands where no exit is in reach", async () => {
    const game = world(rig, [HOME_PLACE, { symbol: AWAY, x: 60 }, { symbol: BELT, x: 61, type: "ASTEROID_FIELD" }], 40);
    rig.game.ship.nav.waypointSymbol = AWAY;
    await rig.arm();
    await ticks(3);
    const reported = await rig.events("planner_no_viable_target");
    expect(reported.map((e) => e.detail.noExitInReach)).toEqual([true]);
    expect(game.moves).toEqual([]);
    // The tank run dry by hand: still stuck, so not news again.
    rig.game.ship.fuel.current = 0;
    await ticks(1);
    expect(await rig.events("planner_no_viable_target")).toHaveLength(1);
  });

  it("reports a ship already idle once more when it loses its way out", async () => {
    world(rig, [HOME_PLACE, { symbol: AWAY, x: 60 }]);
    await rig.arm();
    await ticks(2);
    rig.game.ship.nav.waypointSymbol = AWAY;
    rig.game.ship.fuel.current = 40;
    await ticks(2);
    const reported = await rig.events("planner_no_viable_target");
    expect(reported.map((e) => e.detail.noExitInReach ?? false).sort()).toEqual([false, true]);
  });

  it("neither offers nor accepts a contract whose delivery point cannot be left", async () => {
    const game = world(rig, [HOME_PLACE, { symbol: MARKET, x: 10, market: true }, { symbol: DEST, x: 80 }]);
    rig.game.offered = [contractOf("C-1")];
    await rig.arm();
    await ticks(3);
    expect((await rig.events("contract_evaluated")).map((e) => e.detail.accepted)).toEqual([false]);
    expect(game.moves).toEqual([]);
  });

  it("offers a ship in DRIFT a target as before, and reports it stuck nowhere", async () => {
    const game = world(rig, [HOME_PLACE, { symbol: BELT, x: 90, type: "ASTEROID_FIELD" }]);
    rig.game.ship.nav = { ...rig.game.ship.nav, flightMode: "DRIFT" };
    await rig.arm();
    await ticks(1);
    expect((await rig.one()).asteroidWaypoint).toBe(BELT);
    expect(game.refused).toEqual([]);
  });

  const UNREAD = "X1-TEST-U";
  /** The review's map: the field at 80 can be left over STOP (70 left) or for the unread market 10 on. */
  const trap = () => world(rig, [HOME_PLACE, { symbol: EXIT, x: 50, fuel: true }, { symbol: BELT, x: 80, type: "ASTEROID_FIELD" }, { symbol: UNREAD, x: 90, market: true }]);

  it("tries a known exit before a marketplace that is missing", async () => {
    const game = trap();
    game.missing.add(UNREAD);
    await rig.arm();
    await ticks(3);
    expect(game.moves[0]).toBe(`navigate->${EXIT} from ${HOME}`);
    expect(game.refused).toEqual([]);
  });

  it("evaluates with the unread markets the planner decides with", async () => {
    const game = world(rig, [HOME_PLACE, { symbol: BELT, x: 80, type: "ASTEROID_FIELD" }, { symbol: UNREAD, x: 90, market: true }]);
    game.missing.add(UNREAD);
    await rig.arm("shadow");
    await ticks(1);
    const res = await request(rig.app).get("/api/automation/v1/planner/evaluation").query({ ships: SHIP }).set("Authorization", bearer());
    const [evaluated] = (res.body as { evaluations: { options: { kind: string; target: string }[] }[] }).evaluations;
    expect(evaluated.options).toMatchObject([{ kind: "mining", target: BELT }]);
  });

  /** A ship at AWAY with 40 aboard and no FUEL within it; the delivery point of the offer is 10 past the market. */
  const stuckWorld = () => {
    const game = world(rig, [HOME_PLACE, { symbol: MARKET, x: 10, fuel: true }, { symbol: DEST, x: 20 }, { symbol: AWAY, x: 80 }], 40);
    rig.game.ship.nav.waypointSymbol = AWAY;
    rig.game.offered = [contractOf("C-1")];
    return game;
  };
  const accepts = () => rig.game.count("acceptContract");

  it("accepts no contract through a ship without an exit in reach, on a tick or a replan", async () => {
    stuckWorld();
    await rig.arm();
    await ticks(2);
    await rig.replan();
    await rig.tick();
    expect(accepts()).toBe(0);
  });

  it.each(["tick", "replan"])("discovers through the next ship that can leave, on a %s", async (how) => {
    stuckWorld();
    const able = { ...structuredClone(rig.game.ship), symbol: "MINING-2", nav: { ...rig.game.ship.nav, waypointSymbol: HOME } };
    const getShips = rig.game.clients.getShips;
    rig.game.clients.getShips = async () => [...(await getShips()), able];
    await rig.arm();
    if (how === "tick") await rig.tick();
    else {
      await rig.tasks().getOrCreate(SHIP);
      await rig.tasks().getOrCreate(able.symbol);
      await rig.replan();
      await rig.tick();
    }
    expect(accepts()).toBe(1);
  });

  it("gives a ship without an exit in reach no contract from a row that holds no route", async () => {
    const game = stuckWorld();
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
      travelDistance: 0,
      procurementMarket: MARKET,
      operatorAccepted: false,
    });
    await rig.arm();
    await ticks(2);
    expect((await rig.one()).contractId).toBeNull();
    expect(game.moves).toEqual([]);
  });

  it("reports a ship without an exit once, however a stored read flaps", async () => {
    const game = world(rig, [HOME_PLACE, { symbol: AWAY, x: 60 }, { symbol: UNREAD, x: 90, market: true }], 40);
    rig.game.ship.nav.waypointSymbol = AWAY;
    await rig.arm();
    for (let i = 0; i < 6; i++) {
      if (i % 2 === 0) game.unread.add(UNREAD);
      else game.unread.clear();
      await ticks(1);
    }
    expect((await rig.events("planner_no_viable_target")).length).toBeLessThanOrEqual(2);
  });
});

/** meta#545: a ship in a flight mode other than CRUISE, through whole runs. The world charges what the mode burns. */
describe("other flight modes (meta#545)", () => {
  const rig = new Rig();
  beforeAll(() => rig.start());
  afterAll(() => rig.stop());
  beforeEach(() => rig.reset());
  afterEach(() => rig.close());

  const fly = async (done: () => boolean | Promise<boolean>, ticks = 60): Promise<void> => {
    for (let i = 0; i < ticks && !(await done()); i++) {
      await rig.tick();
      rig.clock.advance(STEP_MS);
    }
  };
  const fulfilled = async () => (await rig.events("contract_fulfilled")).length > 0;
  const owing = (units: number, status: "accepted" | null = "accepted", deadline = "2026-06-01T00:00:00Z") => {
    const contract = contractOf("C-1");
    contract.terms.deadline = deadline;
    contract.terms.deliver[0].unitsRequired = units;
    rig.game.offered = [{ ...contract, accepted: status !== null }];
    if (status === null) return Promise.resolve();
    return new ContractRepo(rig.pool, rig.clock).record({
      contractId: "C-1",
      tradeSymbol: "IRON_ORE",
      destinationWaypoint: DEST,
      unitsRequired: units,
      totalPayment: 20_000,
      status,
      expectedProfit: 15_000,
      cycleHours: 1,
      travelDistance: 50,
      procurementMarket: MARKET,
      operatorAccepted: false,
    });
  };
  const inMode = (flightMode: string, places: Place[], at = HOME, fuel = 100) => {
    const game = world(rig, places, fuel);
    rig.game.ship.nav = { ...rig.game.ship.nav, waypointSymbol: at, flightMode };
    // Only MARKET trades the good.
    const stored = rig.game.clients.getStoredMarkets;
    rig.game.clients.getStoredMarkets = async (system) =>
      (await stored(system)).map((row) => (row.symbol === MARKET ? row : { ...row, tradeGoods: [] }));
    return game;
  };
  /** HOME sells FUEL, MARKET does not, DEST does: the way back to the market needs a refuel at DEST. */
  const layout = (market: number, dest: number): Place[] => [HOME_PLACE, { symbol: MARKET, x: market, market: true }, { symbol: DEST, x: dest, fuel: true }];

  it.each([
    ["BURN", 10, 30],
    ["STEALTH", 40, 90],
    ["DRIFT", 40, 90],
  ])("a %s ship flies both loads of a contract, refuelling where the check counted on it", async (mode, market, dest) => {
    const game = inMode(mode, layout(market, dest));
    await owing(20);
    await rig.arm();
    await fly(fulfilled);
    expect(game.refused).toEqual([]);
    expect(game.moves.filter((m) => m.startsWith("purchase"))).toHaveLength(2);
    expect(await rig.events("contract_fulfilled")).toHaveLength(1);
    expect(game.moves.includes(`refuel ${DEST}`)).toBe(mode !== "DRIFT");
    expect(rig.game.ship.nav.flightMode).toBe(mode);
  });

  // No FUEL at MARKET or DEST. From MARKET with the fuel given: 10 to DEST, then 10 on to the only FUEL in reach.
  it.each([
    ["BURN", 39, false],
    ["BURN", 40, true],
    ["STEALTH", 19, false],
    ["STEALTH", 20, true],
    ["DRIFT", 1, false],
    ["DRIFT", 2, true],
  ])("a %s ship with %i fuel takes an accepted contract only with a way out", async (mode, fuel, taken) => {
    const game = inMode(mode, [HOME_PLACE, { symbol: MARKET, x: 20, market: true }, { symbol: DEST, x: 30 }, { symbol: "X1-TEST-OUT", x: 40, fuel: true }], MARKET, fuel);
    await owing(2);
    await rig.arm();
    await fly(async () => !taken || (await fulfilled()), taken ? 60 : 1);
    await rig.tick(3);
    expect(game.refused).toEqual([]);
    expect(game.moves.includes(`purchase ${MARKET}`)).toBe(taken);
    const rows = await rig.pool.query<{ status: string }>("SELECT status FROM contract WHERE contract_id = 'C-1'");
    expect(rows.rows[0].status).toBe(taken ? "fulfilled" : "accepted");
  });

  // MARKET to DEST and back and to DEST again, then 10 to the exit, without FUEL on the way: 40 of distance.
  it.each([
    ["BURN", 79, 80],
    ["STEALTH", 39, 40],
    ["DRIFT", 3, 4],
  ])("a %s ship does not accept a contract it cannot fly to the end, and does once it can", async (mode, fuel, enough) => {
    const places = [{ symbol: MARKET, x: 0, market: true }, { symbol: DEST, x: 10 }, { symbol: "X1-TEST-OUT", x: 20, fuel: true }];
    inMode(mode, [{ symbol: HOME, x: 500, fuel: true }, ...places], MARKET, fuel);
    const accepted: string[] = [];
    rig.game.clients.acceptContract = ((id: string) => {
      accepted.push(id);
      rig.game.offered = rig.game.offered.map((c) => ({ ...c, accepted: true }));
      return Promise.resolve({});
    }) as never;
    await owing(20, null);
    await rig.arm();
    await rig.tick(3);
    expect(accepted).toEqual([]);
    expect((await rig.pool.query("SELECT 1 FROM contract")).rows).toEqual([]);
    expect(await rig.events("contract_not_flyable")).toHaveLength(1);
    rig.game.ship.fuel = { current: enough, capacity: 100 };
    await rig.tick();
    expect(accepted).toEqual(["C-1"]);
  });

  it.each([
    ["DRIFT", 200, false],
    ["DRIFT", 400, true],
    ["CRUISE", 200, true],
    ["BURN", 30, false],
  ])("%s, %i s to the deadline at the market: bought only if it arrives in time", async (mode, seconds, buys) => {
    // 30 units with an engine of 30: CRUISE 40 s, BURN 28 s plus one more, DRIFT 265 s.
    const game = inMode(mode, [HOME_PLACE, { symbol: MARKET, x: 0, market: true }, { symbol: DEST, x: 30, fuel: true }], MARKET);
    rig.game.ship.engine = { speed: mode === "BURN" ? 10 : 30 };
    await owing(2, "accepted", new Date(rig.clock.now().getTime() + seconds * 1000).toISOString());
    await rig.arm();
    await rig.seed({ taskKind: "contract", phase: "CONTRACT_PURCHASE", contractId: "C-1", tradeSymbol: "IRON_ORE", marketWaypoint: MARKET, destinationWaypoint: DEST });
    rig.game.ship.nav = { ...rig.game.ship.nav, status: "DOCKED" };
    await rig.tick();
    expect(game.moves.includes(`purchase ${MARKET}`)).toBe(buys);
    expect(await rig.events("contract_deadline_unreachable")).toHaveLength(buys ? 0 : 1);
    if (!buys) expect((await rig.one()).contractId).toBeNull();
  });

  it("a STEALTH ship is not sent to a field it cannot leave", async () => {
    const game = inMode("STEALTH", [HOME_PLACE, { symbol: "X1-TEST-BELT", x: 60, type: "ASTEROID_FIELD" }]);
    await rig.arm();
    await rig.tick(3);
    expect(game.moves.filter((m) => m.startsWith("navigate"))).toEqual([]);
  });
});
