import type { PoolClient } from "pg";
import { AUTOPILOT_ACTOR } from "../autopilotLifecycle";
import { UpstreamCallError } from "../gameClients";
import { BELT, Rig, SHIP } from "../testSupport/pauseHarness";

jest.mock("../gameClients", () => ({
  ...jest.requireActual<Record<string, unknown>>("../gameClients"),
  createGameClients: () => jest.requireActual<{ delegatingClients: () => unknown }>("../testSupport/pauseHarness").delegatingClients(),
}));

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
const denied = () =>
  new UpstreamCallError("POST /ships/MINING-1/navigate: 403 no access", "denied", "POST /ships/MINING-1/navigate: 403", { status: 403 });

/** meta#424: the autopilot's own take (meta#137) clears its count and checks, inside its transaction, that it is still live. */
describe("the autopilot's take (meta#424)", () => {
  const rig = new Rig();
  beforeAll(() => rig.start());
  afterAll(() => rig.stop());
  beforeEach(async () => {
    await rig.reset();
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await rig.close();
  });

  /** A mining task one `navigate` away, and the game refusing it. */
  const refusing = async () => {
    await rig.seed({ taskKind: "mining", phase: "TRAVEL_TO_ASTEROID", asteroidWaypoint: BELT });
    rig.game.clients.navigate = () => Promise.reject(denied());
    await rig.arm();
  };
  const row = async () => rig.tasks().get(SHIP);
  const taken = () => rig.events("ship_manual_control_taken");

  /**
   * Five refusals whose take waits for the ship's row, held on another connection; `meanwhile` runs while it waits.
   * Resolves once the tick has ended.
   */
  const takeWaiting = async (meanwhile: (holder: PoolClient) => Promise<() => Promise<void>>): Promise<void> => {
    await refusing();
    await rig.tick(4);
    // The tick's own failure write lands first; the lock is taken on the row once the fifth refusal is logged.
    const holder = await rig.pool.connect();
    let after: () => Promise<void> = () => Promise.resolve();
    const original = rig.pool.connect.bind(rig.pool);
    let locked = false;
    const spy = jest.spyOn(rig.pool, "connect").mockImplementation(((...args: unknown[]) => {
      // `pool.query` checks out with a callback; only a transaction asks for a client of its own.
      if (args.length > 0) return (original as (...a: unknown[]) => unknown)(...args);
      return (async () => {
      // The take's checkout is the first transaction after `repeated_denied_tripped`.
      const tripped = await holder.query("SELECT 1 FROM event_log WHERE type = 'repeated_denied_tripped'");
      if (!locked && tripped.rows.length > 0) {
        locked = true;
        await holder.query("BEGIN");
        await holder.query("SELECT 1 FROM ship_task WHERE ship_symbol = $1 FOR UPDATE", [SHIP]);
        const client = await original();
        after = await meanwhile(holder);
        return client;
      }
      return original();
      })();
    }) as never);
    try {
      const tick = rig.tick();
      for (let i = 0; i < 500 && !spy.mock.calls.some((c) => (c as unknown[]).length === 0 && locked); i++) await sleep(10);
      expect(locked).toBe(true);
      await sleep(200);
      await holder.query("COMMIT");
      await tick;
      await after();
    } finally {
      spy.mockRestore();
      holder.release();
    }
  };

  it.each([
    ["an abort", () => rig.abort()],
    ["a switch to shadow", () => rig.arm("shadow")],
  ])("%s while the take waits leaves the ship as it was", async (_name, act) => {
    await takeWaiting(async () => {
      const request = act().then((res) => res.status);
      await rig.untilStatus(_name === "an abort" ? "aborted" : "armed");
      return async () => {
        expect(await request).toBe(200);
      };
    });
    expect(await row()).toMatchObject({ manual: false, asteroidWaypoint: BELT });
    expect(await taken()).toEqual([]);
    expect(await rig.events("manual_task_dropped")).toEqual([]);
  });

  it("a pause while the take waits does not stop it: the step in flight finishes", async () => {
    await takeWaiting(async () => {
      const request = rig.pause().then((res) => res.status);
      await rig.untilStatus("paused");
      return async () => {
        expect(await request).toBe(200);
      };
    });
    expect(await row()).toMatchObject({ manual: true, asteroidWaypoint: null });
    expect(await taken()).toHaveLength(1);
  });

  it("an operator's take at the same moment: one event, the operator's, the task dropped once, no deadlock", async () => {
    await takeWaiting(() => {
      const request = rig.take(SHIP).then((res) => res.status);
      return Promise.resolve(async () => {
        expect(await request).toBe(200);
      });
    });
    expect(await row()).toMatchObject({ manual: true, asteroidWaypoint: null });
    expect(await taken()).toHaveLength(1);
    expect(await rig.events("manual_task_dropped")).toHaveLength(1);
  });

  it("a ship handed back before the next tick needs five new refusals", async () => {
    await refusing();
    await rig.tick(5);
    expect((await row())?.manual).toBe(true);
    expect((await rig.back(SHIP)).status).toBe(200);
    await rig.seed({ taskKind: "mining", phase: "TRAVEL_TO_ASTEROID", asteroidWaypoint: BELT });
    await rig.tick(4);
    expect((await row())?.manual).toBe(false);
    await rig.tick();
    expect((await row())?.manual).toBe(true);
  });

  it("a ship handed back while paused after a take needs five new refusals", async () => {
    await refusing();
    await rig.tick(5);
    await rig.pause();
    await rig.tick();
    expect((await rig.back(SHIP)).status).toBe(200);
    await rig.arm();
    await rig.seed({ taskKind: "mining", phase: "TRAVEL_TO_ASTEROID", asteroidWaypoint: BELT });
    await rig.tick(4);
    expect((await row())?.manual).toBe(false);
  });

  it("an operator take in the middle of the refused step: no autopilot take", async () => {
    await refusing();
    await rig.tick(4);
    let release!: () => void;
    let entered = 0;
    rig.game.clients.navigate = async () => {
      entered++;
      await new Promise<void>((r) => {
        release = r;
      });
      throw denied();
    };
    const tick = rig.tick();
    for (let i = 0; i < 500 && entered === 0; i++) await sleep(10);
    const answer = rig.take(SHIP).then((res) => res.status);
    for (let i = 0; i < 500 && !(await row())?.manual; i++) await sleep(10);
    release();
    await tick;
    expect(await answer).toBe(200);
    expect((await taken()).map((e) => e.detail.actor)).not.toContain(AUTOPILOT_ACTOR);
    expect(await taken()).toHaveLength(1);
    expect(await row()).toMatchObject({ manual: true, asteroidWaypoint: null });
  });

  it("a take that fails is tried again on the next refusal", async () => {
    await refusing();
    await rig.pool.query(`ALTER TABLE ship_task ADD CONSTRAINT no_take CHECK (NOT manual)`);
    try {
      await rig.tick(5);
      expect((await row())?.manual).toBe(false);
    } finally {
      await rig.pool.query(`ALTER TABLE ship_task DROP CONSTRAINT no_take`);
    }
    await rig.tick();
    expect((await row())?.manual).toBe(true);
    expect((await taken()).map((e) => e.detail.actor)).toEqual([AUTOPILOT_ACTOR]);
  });

  it.each([
    ["planner", false],
    ["replan", true],
  ])("five refusals of the %s take no ship", async (_name, replan) => {
    rig.game.clients.getSystemWaypoints = () => Promise.reject(denied());
    await rig.tasks().getOrCreate(SHIP);
    await rig.arm();
    for (let i = 0; i < 5; i++) {
      if (replan) {
        await rig.replan();
        rig.clock.advance(3_600_000);
      }
      await rig.tick();
    }
    expect(await rig.events("repeated_denied_tripped")).not.toEqual([]);
    expect((await row())?.manual).toBe(false);
    expect(await taken()).toEqual([]);
  });
});
