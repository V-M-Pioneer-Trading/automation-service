import type { ShipSnapshot } from "../gameClients";
import { advanceMiningTask } from "../miningTask";
import type { ShipTask, TaskPhase } from "../shipTaskRepo";
import { fakeGameClients } from "../testSupport/fakeGameClients";
import { BELT, MARKET, surveyOf, T0 } from "../testSupport/pauseHarness";

/**
 * meta#453: the operator can dock or fly a ship while the autopilot is off, and the stored task keeps SURVEY or
 * EXTRACT. Both need orbit at the field, so the step gets the ship back there before it surveys or extracts.
 */

const HOUR = 3_600_000;

/** A game that moves the ship as it is told to; every call of `advance` feeds the task it returned into the next. */
const world = (phase: TaskPhase, nav: Partial<ShipSnapshot["nav"]>) => {
  let now = T0.getTime();
  const writes: string[] = [];
  const ship: ShipSnapshot = {
    symbol: "MINING-1",
    nav: { systemSymbol: "X1-TEST", waypointSymbol: BELT, status: "IN_ORBIT", route: { arrival: T0.toISOString() }, ...nav },
    cooldown: { expiration: null },
    fuel: { current: 100, capacity: 100 },
    cargo: { units: 0, capacity: 10, inventory: [] },
  };
  const cooldown = () => ({ expiration: new Date(now + 60_000).toISOString() });
  const clients = fakeGameClients({
    getSystemWaypoints: () =>
      Promise.resolve([
        { symbol: BELT, type: "ASTEROID_FIELD", x: 10, y: 0, traits: [] },
        { symbol: MARKET, type: "PLANET", x: 0, y: 0, traits: [{ symbol: "MARKETPLACE" }] },
      ]),
    getStoredMarket: () => Promise.resolve({ symbol: MARKET, exchange: [{ symbol: "FUEL" }] }),
    orbit: () => {
      writes.push("orbit");
      ship.nav = { ...ship.nav, status: "IN_ORBIT" };
      return Promise.resolve();
    },
    navigate: (_symbol, waypoint) => {
      writes.push(`navigate ${waypoint}`);
      const route = { arrival: new Date(now + HOUR).toISOString() };
      ship.nav = { ...ship.nav, waypointSymbol: waypoint, status: "IN_TRANSIT", route };
      return Promise.resolve({ data: { nav: ship.nav } });
    },
    survey: () => {
      writes.push(`survey ${ship.nav.waypointSymbol} ${ship.nav.status}`);
      return Promise.resolve({ data: { surveys: [surveyOf()], cooldown: cooldown() } });
    },
    extractWithSurvey: () => {
      writes.push(`extract ${ship.nav.waypointSymbol} ${ship.nav.status}`);
      return Promise.resolve({ data: { extraction: { yield: { symbol: "IRON_ORE", units: 3 } }, cooldown: cooldown() } });
    },
  });
  let task: ShipTask = {
    shipSymbol: "MINING-1",
    taskKind: "mining",
    phase,
    waitingUntil: null,
    survey: phase === "EXTRACT" ? surveyOf() : null,
    tradeSymbol: null,
    marketWaypoint: null,
    asteroidWaypoint: BELT,
    failureCount: 0,
    unrelatedFailureCount: 0,
    contractId: null,
    destinationWaypoint: null,
    unitsDelivered: 0,
    cycleStartedAt: null,
    cycleRevenue: 0,
    cycleTravelDistance: 0,
    cycleUnitsExtracted: 0,
    updatedAt: T0,
    manual: false,
    pinnedKind: null,
    cycleId: null,
    cycleBeganAt: null,
  };
  const advance = async (calls = 1) => {
    for (let i = 0; i < calls; i++) {
      const before = writes.length;
      const result = await advanceMiningTask({
        task,
        ship,
        clients,
        clock: { now: () => new Date(now) },
        sellModel: () => Promise.reject(new Error("not selecting")),
      });
      expect(writes.length - before).toBeLessThanOrEqual(1); // one game write per tick per ship
      if (result !== null) task = result.task;
    }
  };
  /** The flight ends: the clock passes the arrival and the game reads the ship in orbit there. */
  const land = () => {
    now = Math.max(now + HOUR, Date.parse(ship.nav.route.arrival));
    ship.nav = { ...ship.nav, status: "IN_ORBIT" };
  };
  return { writes, ship, advance, land, task: () => task };
};

describe.each<[TaskPhase, string]>([
  ["SURVEY", "survey"],
  ["EXTRACT", "extract"],
])("a mining ship that is not in orbit at its field in %s (meta#453)", (phase, action) => {
  const atField = `${action} ${BELT} IN_ORBIT`;

  it("orbits when docked there, then goes on", async () => {
    const w = world(phase, { status: "DOCKED" });
    await w.advance();
    expect(w.writes).toEqual(["orbit"]);
    await w.advance(3);
    expect(w.writes).toEqual(["orbit", atField]);
  });

  it.each<["IN_ORBIT" | "DOCKED", string[]]>([
    ["IN_ORBIT", [`navigate ${BELT}`]],
    ["DOCKED", ["orbit", `navigate ${BELT}`]],
  ])("flies back from another waypoint, %s", async (status, writes) => {
    const w = world(phase, { waypointSymbol: MARKET, status });
    await w.advance();
    expect(w.task().phase).toBe("TRAVEL_TO_ASTEROID");
    await w.advance(3);
    expect(w.writes).toEqual(writes);
    w.land();
    await w.advance(3);
    expect(w.writes).toEqual([...writes, atField]);
  });

  it.each<[string, string, string[]]>([
    ["to the field", BELT, []],
    ["elsewhere", MARKET, [`navigate ${BELT}`]],
  ])("writes nothing to the game in flight %s, and goes on after landing", async (_name, waypointSymbol, flight) => {
    const route = { arrival: new Date(T0.getTime() + HOUR).toISOString() };
    const w = world(phase, { waypointSymbol, status: "IN_TRANSIT", route });
    await w.advance(3);
    expect(w.writes).toEqual([]);
    w.land();
    await w.advance(3);
    if (flight.length > 0) {
      expect(w.writes).toEqual(flight);
      w.land();
      await w.advance(3);
    }
    expect(w.writes).toEqual([...flight, atField]);
  });
});

it("EXTRACT with a full hold still goes to market, wherever the ship is", async () => {
  const w = world("EXTRACT", { waypointSymbol: MARKET });
  w.ship.cargo = { units: 10, capacity: 10, inventory: [{ symbol: "IRON_ORE", units: 10 }] };
  await w.advance();
  expect(w.task().phase).toBe("TRAVEL_TO_MARKET");
  expect(w.writes).toEqual([]);
});
