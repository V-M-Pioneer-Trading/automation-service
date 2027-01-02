import { contextOf, Planner, type SharedContext } from "../planner";
import { fuelAwareRoute, planTrip, planTripOut, routeOut, straightRoute, straightTrip, type RouteWaypoint } from "../routeCost";
import { contractOf, DEST, MARKET } from "../testSupport/pauseHarness";

/** meta#457: the one fuel judgement of planner and travel. */

const at = (symbol: string, x: number, hasFuelStation = false): RouteWaypoint => ({ symbol, x, y: 0, hasFuelStation });

describe("planTrip (meta#457)", () => {
  const map = [at("HOME", 0, true), at("F", 80, true), at("M", 90), at("D", 150)];

  it("names the first hop, the whole length and the fuel needed to the next refuel point", () => {
    expect(planTrip(map, "HOME", ["M", "D"], 100, 100)).toEqual({ distance: 170, nextHop: "M", fuelNeeded: 100 });
    expect(planTrip(map, "M", ["D"], 10, 100)).toEqual({ distance: 80, nextHop: "F", fuelNeeded: 10 });
    expect(planTrip(map, "F", ["D"], 10, 100)).toEqual({ distance: 70, nextHop: "D", fuelNeeded: 70 });
  });

  it("finds no route that the fuel aboard cannot start, and none to a waypoint it does not know", () => {
    expect(planTrip(map, "M", ["D"], 9, 100)).toBeNull();
    expect(planTrip(map, "HOME", ["NOWHERE"], 100, 100)).toBeNull();
  });

  it("has nothing left to fly at the target", () => {
    expect(planTrip(map, "D", ["D"], 0, 100)).toEqual({ distance: 0, nextHop: null, fuelNeeded: 0 });
  });

  it("takes each leg on what the one before leaves, over as many targets as given", () => {
    expect(planTrip(map, "HOME", ["M", "F", "HOME"], 100, 100)).toEqual({ distance: 180, nextHop: "M", fuelNeeded: 100 });
  });

  it("charges a hop as the game does: rounded, at least 1", () => {
    expect(fuelAwareRoute([at("A", 0), at("B", 100.4)], "A", "B", 100)).toMatchObject({ distance: 100.4, fuelLeft: 0 });
    expect(fuelAwareRoute([at("A", 0), at("B", 100.5)], "A", "B", 100)).toBeNull();
    expect(fuelAwareRoute([at("A", 0), at("B", 0)], "A", "B", 0, 100)).toBeNull();
  });
});

describe("a route the ship can leave (meta#456)", () => {
  const unread = (symbol: string, x: number): RouteWaypoint => ({ symbol, x, y: 0, hasFuelStation: false, mayHaveFuel: true });

  it("tells a target out of range from one that cannot be left", () => {
    expect(routeOut([at("A", 0, true), at("T", 110)], "A", "T", 100, 100)).toBe("unreachable");
    expect(routeOut([at("A", 0, true), at("T", 90)], "A", "T", 100, 100)).toBe("no-way-out");
  });

  it("takes a better last stop, and leaves the exit flight out of the route but in the fuel needed", () => {
    // Direct leaves 40 at T, too little for the 50 back; over S 80 is left there.
    const map = [at("A", 0, true), at("S", 40, true), at("T", 60)];
    expect(routeOut(map, "A", "T", 100, 100)).toMatchObject({ route: { distance: 60, hops: [{ symbol: "T", fuel: 60 }] }, fuelNeeded: 80 });
    const far = [at("A", 0, true), at("S", -10, true), at("T", 60)];
    expect(routeOut(far, "A", "T", 100, 100)).toBe("no-way-out");
  });

  it("takes an unread marketplace for an exit, after a known one, and never for a stop", () => {
    expect(routeOut([at("A", 0, true), at("T", 60), unread("U", 90)], "A", "T", 100, 100)).toMatchObject({ fuelNeeded: 90 });
    expect(routeOut([at("A", 0, true), unread("T", 90)], "A", "T", 100, 100)).toMatchObject({ fuelNeeded: 90 });
    expect(routeOut([at("A", 0, true), unread("U", 80), at("T", 150)], "A", "T", 100, 100)).toBe("unreachable");
  });

  it("asks no exit for a target that sells FUEL, nor of a ship without a tank", () => {
    expect(routeOut([at("A", 0), at("T", 90, true)], "A", "T", 90, 100)).toMatchObject({ fuelNeeded: 90 });
    expect(routeOut([at("A", 0), at("T", 500)], "A", "T", 0, 0)).toMatchObject({ fuelNeeded: 0 });
  });

  it("appends the exit to a trip of several targets, and keeps its length out of the distance", () => {
    const map = [at("M", 0, true), at("D", 30), at("E", 50, true)];
    expect(planTripOut(map, "M", ["D", "M", "D"], 100, 100)).toEqual({ distance: 90, nextHop: "D", fuelNeeded: 60 });
    expect(planTripOut([at("M", 0, true), at("D", 90)], "M", ["M", "D"], 100, 100)).toBeNull();
  });
});

describe("a contract's evaluation charges hops as the route does (meta#457)", () => {
  const none = undefined as never;
  const planner = new Planner(none, none, none, none, none, none);
  const shared = {
    credits: 100_000,
    committedCredits: 0,
    knobs: {},
    model: { speedUnitsPerHour: 100, transactOverheadHours: 0.1, fuelCreditsPerUnitDistance: 1, provenance: {} },
  } as unknown as SharedContext;
  const evaluate = (points: { symbol: string; x: number; y: number }[], from: string, sellsFuel: string[], aboard = 100) =>
    planner.evaluateContract({
      contract: contractOf("C-1"),
      ship: {
        symbol: "S",
        nav: { systemSymbol: "X1", waypointSymbol: from, status: "DOCKED", route: { arrival: "" } },
        cooldown: { expiration: null },
        fuel: { current: aboard, capacity: 100 },
        cargo: { units: 0, capacity: 10, inventory: [] },
      },
      context: contextOf("X1", { waypoints: points.map((p) => ({ ...p, type: "PLANET", traits: [] })), refuelPoints: new Set(sellsFuel), unreadMarkets: new Set(), rows: new Map(), sites: new Map() }, shared),
      markets: [{ symbol: MARKET, tradeGoods: [{ symbol: "IRON_ORE", sellPrice: 3, purchasePrice: 5 }] }],
    });

  it("judges a market reached from the ship's own waypoint on the fuel aboard there (meta#456)", () => {
    const points = [
      { symbol: MARKET, x: 0, y: 0 },
      { symbol: "HERE", x: 0, y: 10 },
      { symbol: "WEST", x: -60, y: 0 },
      { symbol: "EAST", x: 85, y: 0 },
      { symbol: DEST, x: 40, y: 0 },
    ];
    expect(evaluate(points, "HERE", ["WEST", "EAST"], 50).procurementMarket).toBeNull();
    expect(evaluate(points, "HERE", ["WEST", "EAST", "HERE"], 50).procurementMarket).toBe(MARKET);
  });

  it("accepts legs of 52 and 48 on a tank of 100", () => {
    const points = [
      { symbol: "HOME", x: 0, y: 0 },
      { symbol: MARKET, x: 27, y: -45 },
      { symbol: DEST, x: -14, y: -21 },
    ];
    expect(evaluate(points, "HOME", ["HOME", DEST]).procurementMarket).toBe(MARKET);
  });

  it("charges nothing for the way to a market the ship is already at", () => {
    const points = [
      { symbol: MARKET, x: 0, y: 0 },
      { symbol: DEST, x: 100, y: 0 },
    ];
    expect(evaluate(points, MARKET, [DEST]).procurementMarket).toBe(MARKET);
  });
});

describe("planTrip over several contract trips (meta#465)", () => {
  // MARKET and STOP sell FUEL, the delivery point does not. Market to delivery is 60, stop to delivery 50.
  const map: RouteWaypoint[] = [
    { symbol: "MARKET", x: 0, y: 0, hasFuelStation: true },
    { symbol: "STOP", x: 60, y: 50, hasFuelStation: true },
    { symbol: "DEST", x: 60, y: 0, hasFuelStation: false },
  ];

  it("takes the detour that leaves enough for the way back when the shortest legs do not", () => {
    // Direct: 40 left at the delivery point, 60 to the market and 50 to the stop. Over the stop: 50 left.
    const plan = planTrip(map, "MARKET", ["DEST", "MARKET", "DEST"], 100, 100);
    const viaStop = Math.hypot(60, 50) + 50;
    expect(plan?.nextHop).toBe("STOP");
    // out over the stop, back over the stop, and the last delivery direct
    expect(plan?.distance).toBeCloseTo(viaStop + viaStop + 60);
  });

  it("keeps the shortest legs when they fly the whole sequence", () => {
    expect(planTrip(map, "MARKET", ["DEST"], 100, 100)).toEqual({ distance: 60, nextHop: "DEST", fuelNeeded: 60 });
  });

  it("stays fast over thousands of trips", () => {
    // A full system beside the two: without reusing legs every one of the 9,999 searches it again.
    const others = Array.from({ length: 80 }, (_, i) => at(`W${String(i)}`, -i / 100, true));
    const near: RouteWaypoint[] = [at("MARKET", 0, true), at("DEST", 30), ...others];
    const targets = ["DEST", ...Array.from({ length: 4999 }, () => ["MARKET", "DEST"]).flat()];
    const started = Date.now();
    expect(planTrip(near, "MARKET", targets, 100, 100)?.distance).toBe(30 * 9999);
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe("a ship with no tank flies straight for free (meta#490)", () => {
  const map = [at("MARKET", 0), at("DEST", 100)];

  it.each(["CRUISE", "BURN", "DRIFT", "STEALTH"])("uses no fuel in %s", (mode) => {
    expect(straightRoute(mode, map, "MARKET", "DEST", 0, 0)).toMatchObject({ distance: 100, fuelUsed: 0, fuelLeft: 0 });
    expect(straightTrip(mode)(map, "MARKET", ["DEST"], 0, 0)).toEqual({ distance: 100, nextHop: "DEST", fuelNeeded: 0 });
  });
});
