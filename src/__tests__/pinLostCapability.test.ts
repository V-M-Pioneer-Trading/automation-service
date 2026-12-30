import request from "supertest";
import { forceAnomalyTick } from "../testSupport/appHooks";
import { bearer } from "../testSupport/authTokens";
import { BASE, BELT, MARKET, Rig, SHIP } from "../testSupport/pauseHarness";

jest.mock("../gameClients", () => ({
  ...jest.requireActual<object>("../gameClients"),
  createGameClients: () => jest.requireActual<{ delegatingClients: () => unknown }>("../testSupport/pauseHarness").delegatingClients(),
}));

/**
 * meta#362: a ship pinned to mining that lost its mining laser waits, keeps its
 * pin and raises no `ship_idle`; with the mounts back it mines again.
 */

const LASER = { symbol: "MOUNT_MINING_LASER_I" };
const SURVEYOR = { symbol: "MOUNT_SURVEYOR_I" };
const IDLE_MINUTES = 10; // the default of anomaly.shipIdleMinutes

const rig = new Rig();

beforeAll(() => rig.start());
afterAll(() => rig.stop());
beforeEach(async () => {
  await rig.reset();
  rig.game.clients.getSystemWaypoints = () =>
    Promise.resolve([
      { symbol: MARKET, type: "PLANET", x: 0, y: 0, traits: [{ symbol: "MARKETPLACE" }] },
      { symbol: BELT, type: "ASTEROID_FIELD", x: 5, y: 0, traits: [{ symbol: "COMMON_METAL_DEPOSITS" }] },
    ]);
  // A buyer for the belt's ores, or it is no candidate (meta#532).
  rig.game.stored = { symbol: MARKET, exchange: [{ symbol: "FUEL" }], imports: [{ symbol: "IRON_ORE" }] };
  rig.game.ship.mounts = [SURVEYOR];
  await rig.tasks().getOrCreate(SHIP);
  await rig.tasks().setPin(SHIP, "mining");
  expect((await rig.arm()).status).toBe(200);
});
afterEach(() => rig.close());

const idleTooLong = async () => {
  rig.clock.advance((IDLE_MINUTES + 1) * 60_000);
  await forceAnomalyTick(rig.app);
};
const idleAnomalies = async () => (await rig.pool.query("SELECT 1 FROM anomaly WHERE type = 'ship_idle'")).rowCount;
const row = () => rig.tasks().get(SHIP);
const idleAndPinned = { asteroidWaypoint: null, contractId: null, pinnedKind: "mining" };

describe("a pinned ship that lost its capability (meta#362)", () => {
  it.each(["the walk", "a replan"])("gets no task through %s, keeps its pin and raises no ship_idle", async (path) => {
    if (path === "a replan") expect((await rig.replan()).status).toBe(200);
    await rig.tick();
    await idleTooLong();

    expect(await row()).toMatchObject(idleAndPinned);
    expect(await rig.events("replan_executed")).toHaveLength(path === "a replan" ? 1 : 0);
    expect(rig.game.dispatches()).toEqual([]);
    expect(await idleAnomalies()).toBe(0);
  });

  it("mines again on the next tick once the mounts are back, with no new pin", async () => {
    await rig.tick();
    expect(await row()).toMatchObject(idleAndPinned);

    rig.game.ship.mounts = [LASER, SURVEYOR];
    await rig.tick();

    expect(await row()).toMatchObject({ taskKind: "mining", asteroidWaypoint: BELT, pinnedKind: "mining" });
    expect(await rig.events("ship_pinned")).toEqual([]);
  });

  it("is read with its pin and why it cannot mine", async () => {
    await rig.tick();

    const res = await request(rig.app).get(`${BASE}/ships/${SHIP}`).set("Authorization", bearer());

    expect((res.body as { task: unknown }).task).toMatchObject({ pinnedKind: "mining", unable: [{ kind: "mining", reason: "cannot mine: no mining mount" }] });
  });
});
