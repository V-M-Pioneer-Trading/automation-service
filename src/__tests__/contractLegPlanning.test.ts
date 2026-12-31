import type { ContractRecord } from "../contractRepo";
import { advanceContractTask } from "../contractTask";
import type { ShipSnapshot } from "../gameClients";
import { advanceScoutTask, startScoutTask } from "../scoutTask";
import type { ShipTask, TaskPhase } from "../shipTaskRepo";
import { fakeGameClients } from "../testSupport/fakeGameClients";

/** Gaps of the move to routines (meta#447): what each leg tells travel to plan for past its own flight. */

const NOW = new Date("2026-01-01T00:00:00Z");
const clock = { now: () => NOW };
const task = { shipSymbol: "SHIP-1", failureCount: 0, waitingUntil: null, unitsDelivered: 0 } as ShipTask;

const ship = (at: string, fuel: number): ShipSnapshot => ({
  symbol: "SHIP-1",
  nav: { systemSymbol: "X1", waypointSymbol: at, status: "DOCKED", route: { arrival: NOW.toISOString() } },
  cooldown: { expiration: null },
  fuel: { current: fuel, capacity: 100 },
  cargo: { units: 0, capacity: 10, inventory: [] },
});

/** Waypoints on a line; FUEL is sold at `fuelAt` only. Records what reaches the game. */
const world = (waypoints: Record<string, number>, fuelAt: string[]) => {
  const writes: string[] = [];
  const clients = fakeGameClients({
    getSystemWaypoints: () =>
      Promise.resolve(
        Object.entries(waypoints).map(([symbol, x]) => ({ symbol, type: "PLANET", x, y: 0, traits: [{ symbol: "MARKETPLACE" }] }))
      ),
    getStoredMarket: (symbol: string) => Promise.resolve({ symbol, exchange: fuelAt.includes(symbol) ? [{ symbol: "FUEL" }] : [] }),
    refuel: () => {
      writes.push("refuel");
      return Promise.resolve({ data: {} });
    },
    orbit: () => {
      writes.push("orbit");
      return Promise.resolve();
    },
  });
  return { clients, writes };
};

const contract: ContractRecord = {
  contractId: "C-1",
  tradeSymbol: "IRON_ORE",
  destinationWaypoint: "X1-DEST",
  unitsRequired: 20,
  totalPayment: 20_000,
  status: "assigned",
  expectedProfit: 15_000,
  cycleHours: 1,
  travelDistance: 30,
  procurementMarket: "X1-MARKET",
  operatorAccepted: false,
};

const leg = (phase: TaskPhase, at: string, fuel: number, waypoints: Record<string, number>, fuelAt: string[]) => {
  const { clients, writes } = world(waypoints, fuelAt);
  const run = advanceContractTask({ task: { ...task, taskKind: "contract", phase }, ship: ship(at, fuel), clients, clock, contract });
  return run.then((result) => ({ event: result?.event, writes }));
};

it("the market leg leaves with the fuel for the delivery leg, where the later trips have no route", async () => {
  const got = await leg("CONTRACT_TRAVEL_TO_MARKET", "X1-HOME", 65, { "X1-HOME": 0, "X1-MARKET": 30, "X1-DEST": 70 }, ["X1-HOME"]);

  expect(got).toEqual({ event: "contract_refuel", writes: ["refuel"] });
});

it("the delivery leg leaves with the fuel for the loads still to buy", async () => {
  const got = await leg("CONTRACT_TRAVEL_TO_DESTINATION", "X1-HOME", 50, { "X1-HOME": 0, "X1-DEST": 20, "X1-MARKET": 30 }, ["X1-HOME"]);

  expect(got).toEqual({ event: "contract_refuel", writes: ["refuel"] });
});

it("a scout does not fly to a market it could not leave", async () => {
  const { clients, writes } = world({ "X1-HOME": 0, "X1-FAR": 80 }, ["X1-HOME"]);

  await expect(
    advanceScoutTask({ task: startScoutTask(task, "X1-FAR"), ship: { ...ship("X1-HOME", 100) }, clients, clock })
  ).rejects.toThrow("that leaves a way out");
  expect(writes).toEqual([]);
});
