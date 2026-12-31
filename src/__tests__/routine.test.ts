import type { Clock } from "../clock";
import type { GameClients, ShipSnapshot } from "../gameClients";
import { loadRoutine } from "../routine";
import { advanceScoutTask, startScoutTask } from "../scoutTask";
import { idleTask, type ShipTask } from "../shipTaskRepo";
import { fakeGameClients } from "../testSupport/fakeGameClients";

/** How the interpreter moves through a routine (meta#425). */

const NOW = new Date("2026-01-01T00:00:00Z");
const clock: Clock = { now: () => NOW };

const task = (phase: ShipTask["phase"] = "SCOUT_TRAVEL"): ShipTask => ({
  ...startScoutTask(
    {
      shipSymbol: "SHIP-1",
      taskKind: "mining",
      phase: "TRAVEL_TO_ASTEROID",
      waitingUntil: null,
      survey: null,
      tradeSymbol: null,
      marketWaypoint: null,
      asteroidWaypoint: null,
      failureCount: 0,
      unrelatedFailureCount: 0,
      contractId: null,
      destinationWaypoint: null,
      unitsDelivered: 0,
      cycleStartedAt: null,
      cycleRevenue: 0,
      cycleTravelDistance: 0,
      cycleUnitsExtracted: 0,
      updatedAt: NOW,
      manual: false,
      pinnedKind: null,
      cycleId: null,
      cycleBeganAt: null,
    },
    "X1-MARKET"
  ),
  phase,
});

const ship = (waypointSymbol: string, status: ShipSnapshot["nav"]["status"], cargo = 0): ShipSnapshot => ({
  symbol: "SHIP-1",
  nav: { systemSymbol: "X1", waypointSymbol, status, route: { arrival: NOW.toISOString() } },
  cooldown: { expiration: null },
  fuel: { current: 100, capacity: 100 },
  cargo: { units: cargo, capacity: 10, inventory: [] },
});

describe("a scout that is not where the step leaves it", () => {
  it("goes on to the market read when docked at its market, without leaving the dock", async () => {
    const clients = fakeGameClients({}); // an orbit or navigate would reject

    const result = await advanceScoutTask({ task: task(), ship: ship("X1-MARKET", "DOCKED"), clients, clock });

    expect(result).toMatchObject({ event: "scout_arrived", task: { phase: "SCOUT_REFRESH" } });
  });

  it("is sent to its market after landing elsewhere, orbiting first", async () => {
    const calls: string[] = [];
    const clients = fakeGameClients({
      // meta#457: travel reads the stored waypoints before it flies.
      getSystemWaypoints: () =>
        Promise.resolve([
          { symbol: "X1-BELT", type: "PLANET", x: 0, y: 0, traits: [] },
          { symbol: "X1-MARKET", type: "PLANET", x: 3, y: 4, traits: [{ symbol: "MARKETPLACE" }] },
        ]),
      getStoredMarket: () => Promise.resolve({ symbol: "X1-MARKET", exchange: [{ symbol: "FUEL" }] }),
      orbit: jest.fn(() => {
        calls.push("orbit");
        return Promise.resolve({});
      }),
      navigate: jest.fn((_ship: string, destination: string) => {
        calls.push(`navigate ${destination}`);
        return Promise.resolve({ data: { nav: { route: { arrival: NOW.toISOString() } } } }) as ReturnType<
          GameClients["navigate"]
        >;
      }),
    });

    await advanceScoutTask({ task: task(), ship: ship("X1-BELT", "DOCKED"), clients, clock });
    await advanceScoutTask({ task: task(), ship: ship("X1-BELT", "IN_ORBIT"), clients, clock });

    expect(calls).toEqual(["orbit", "navigate X1-MARKET"]);
  });
});

describe("a loop through a switch", () => {
  const advance = loadRoutine("scout", {
    do: [
      { SCOUT_TRAVEL: { call: "goTo", with: { place: "assignedMarket" } } },
      { SCOUT_REFRESH: { call: "readMarket", with: { place: "assignedMarket" } } },
      { again: { switch: [{ full: { when: "cargoFull", then: "end" } }, { more: { then: "SCOUT_TRAVEL" } }] } },
    ],
  });
  const clients = fakeGameClients({ getStoredMarket: () => Promise.resolve(null), getFreshMarket: () => Promise.resolve({ symbol: "X1-MARKET" }) });
  const read = (cargo: number) =>
    advance({ task: task("SCOUT_REFRESH"), ship: ship("X1-MARKET", "DOCKED", cargo), clients, clock });

  it("goes back to the earlier step, and runs it again", async () => {
    const back = await read(0);
    expect(back).toMatchObject({ event: "scout_market_refresh", task: task("SCOUT_TRAVEL") });

    const again = await advance({ task: task("SCOUT_TRAVEL"), ship: ship("X1-MARKET", "DOCKED"), clients, clock });
    expect(again).toMatchObject({ event: "scout_arrived", task: { phase: "SCOUT_REFRESH" } });
  });

  it("leaves when its condition says so", async () => {
    const done = await read(10);

    expect(done?.task).toEqual(idleTask(task("SCOUT_REFRESH")));
  });
});
