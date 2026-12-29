import request from "supertest";
import { DispatchLock } from "../dispatchLock";
import { bearer } from "../testSupport/authTokens";
import { createTestApp } from "../testSupport/createTestApp";
import { BASE, Rig } from "../testSupport/pauseHarness";

jest.mock("../gameClients", () => ({
  ...jest.requireActual<Record<string, unknown>>("../gameClients"),
  createGameClients: () => jest.requireActual<{ delegatingClients: () => unknown }>("../testSupport/pauseHarness").delegatingClients(),
}));

/** meta#48: the dead-man switch. A host timer pings this route; a 503 (or silence) pages the operator. */
describe("GET /api/automation/heartbeat (meta#48)", () => {
  const rig = new Rig();
  beforeAll(() => rig.start());
  afterAll(() => rig.stop());
  beforeEach(() => rig.reset());
  afterEach(() => rig.close());

  const beat = async () => {
    const res = await request(rig.app).get("/api/automation/heartbeat");
    expect(res.headers["cache-control"]).toBe("no-store");
    return res;
  };
  const status = async () => (await beat()).status;

  it("is healthy while disarmed, with no token and no tick", async () => {
    const res = await beat();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok" });
  });

  const STALE_MS = 5 * 60_000;

  describe.each(["live", "shadow"] as const)("armed %s", (mode) => {
    beforeEach(async () => {
      expect((await rig.arm(mode)).status).toBe(200);
    });

    it("is 503 before any tick has completed", async () => {
      const res = await beat();
      expect(res.status).toBe(503);
      expect((res.body as { error: { message: string } }).error.message).toContain("no scheduler tick");
    });

    it("is 200 after a tick, and stays so however old the last event is", async () => {
      await rig.tick();
      expect(await status()).toBe(200);
      rig.clock.advance(3_600_000);
      await rig.tick();
      expect(await status()).toBe(200);
    });

    it("turns 503 once more than 5 minutes pass without a completed tick", async () => {
      await rig.tick();
      rig.clock.advance(STALE_MS);
      expect(await status()).toBe(200);
      rig.clock.advance(1);
      expect(await status()).toBe(503);
    });
  });

  it("is not kept healthy by a tick that throws on the fleet read", async () => {
    await rig.arm();
    rig.game.clients.getShips = () => Promise.reject(new Error("agent-service down"));
    await rig.tick();
    expect(await status()).toBe(503);
  });

  it("counts a tick in which one ship's step failed", async () => {
    await rig.arm();
    rig.game.clients.getKnownSystems = () => Promise.reject(new Error("planner read failed"));
    await rig.tick();
    expect(await rig.events("mining_tick_error")).not.toHaveLength(0);
    expect(await status()).toBe(200);
  });

  it("stays 503 on a standby: another instance holds the dispatch lock", async () => {
    const other = new DispatchLock(rig.pool, "dispatch:fleet");
    expect(await other.acquire()).toBe(true);
    try {
      await rig.arm();
      await rig.tick();
      expect(await rig.events("dispatch_standby")).toHaveLength(1);
      expect(await status()).toBe(503);
    } finally {
      await other.release();
    }
  });

  it.each(["pause", "abort"] as const)("is 200 after %s, however long ago the last tick was", async (action) => {
    await rig.arm();
    expect((await rig[action]()).status).toBe(200);
    rig.clock.advance(3_600_000);
    expect(await status()).toBe(200);
  });

  it("is 503 while armed without a scheduler (no mining config)", async () => {
    const app = createTestApp(rig.pool, rig.clock);
    expect((await request(app).post(`${BASE}/arm`).set("Authorization", bearer()).send({ mode: "live" })).status).toBe(200);
    expect((await request(app).get("/api/automation/heartbeat")).status).toBe(503);
    await request(app).post(`${BASE}/abort`).set("Authorization", bearer());
  });
});
