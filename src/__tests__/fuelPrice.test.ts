import request from "supertest";
import { MARKET, Rig } from "../testSupport/pauseHarness";

jest.mock("../gameClients", () => ({
  ...jest.requireActual<object>("../gameClients"),
  createGameClients: () => jest.requireActual<{ delegatingClients: () => unknown }>("../testSupport/pauseHarness").delegatingClients(),
}));

// meta#459: a refuel answers in market units, and one market unit is 100 fuel.
describe("the measured fuel price (meta#459)", () => {
  const rig = new Rig();
  beforeAll(() => rig.start());
  afterAll(() => rig.stop());
  beforeEach(() => rig.reset());
  afterEach(() => rig.close());

  it("is 0.72 credits per distance after a tick buys 3 market units for 216 credits", async () => {
    rig.game.ship.nav = { ...rig.game.ship.nav, status: "DOCKED" };
    rig.game.ship.fuel = { current: 100, capacity: 400 };
    rig.game.clients.refuel = () => {
      rig.game.calls.push("refuel");
      return Promise.resolve({ data: { transaction: { units: 3, totalPrice: 216 } } });
    };
    await rig.seed({ taskKind: "scout", phase: "SCOUT_REFRESH", asteroidWaypoint: MARKET });
    expect((await rig.arm()).status).toBe(200);
    // Nor does the rule that asks for a contract read anything (meta#511).
    await rig.pool.query("UPDATE knob SET value = 0 WHERE name = 'contract.taskWeight'");

    await rig.tick();

    const res = await request(rig.app).get("/api/automation/v1/planner/model");
    const { model } = res.body as { model: { fuelCreditsPerUnitDistance: number; provenance: { fuel: string } } };
    expect(model.provenance.fuel).toBe("measured");
    expect(model.fuelCreditsPerUnitDistance).toBeCloseTo(0.72);
    // No new game request: these are the refuelling tick's calls as they were before the fix. The stored waypoints,
    // asked for a yard (meta#518), reach no game.
    expect(rig.game.calls).toEqual(["getShips", "getStoredWaypoints", "getStoredMarket", "refuel"]);
  });
});
