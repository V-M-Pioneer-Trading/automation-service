import { fuelAwareRoute, planTrip, type RouteWaypoint } from "../routeCost";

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
