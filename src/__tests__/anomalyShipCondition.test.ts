import type { Pool } from "pg";
import { AnomalyChecker, AnomalyRepo } from "../anomaly";
import { AnomalyScheduler } from "../anomalyScheduler";
import { AutopilotState } from "../autopilotState";
import { createPool, migrate } from "../db";
import { EventLog } from "../eventLog";
import type { ShipSnapshot } from "../gameClients";
import { KnobRepo } from "../knobs";
import { MarketIntelRepo } from "../marketIntelRepo";
import { ShipTaskRepo } from "../shipTaskRepo";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { fakeGameClients } from "../testSupport/fakeGameClients";
import { resetDatabase } from "../testSupport/resetDatabase";

/** A worn part of any ship of the stored copy is a problem (meta#527). Nothing is repaired and no work changes. */

interface Conditions {
  frame?: number;
  reactor?: number;
  engine?: number;
}

const ship = (symbol: string, c: Conditions = {}): ShipSnapshot => ({
  symbol,
  nav: { systemSymbol: "X1-S", waypointSymbol: "X1-S-A", status: "DOCKED", route: {} as ShipSnapshot["nav"]["route"] },
  cooldown: { expiration: null },
  fuel: { current: 10, capacity: 10 },
  cargo: { units: 0, capacity: 10, inventory: [] },
  ...(c.frame === undefined ? {} : { frame: { condition: c.frame } }),
  ...(c.reactor === undefined ? {} : { reactor: { condition: c.reactor } }),
  ...(c.engine === undefined ? {} : { engine: { condition: c.engine } }),
});

describe("ship condition low", () => {
  let pool: Pool;
  let clock: FakeClock;
  let repo: AnomalyRepo;
  let copy: ShipSnapshot[] | Error;
  let replans: number;
  const schedulers: AnomalyScheduler[] = [];

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDatabase(pool);
    clock = new FakeClock(new Date("2026-01-01T00:00:00Z"));
    repo = new AnomalyRepo(pool, clock);
    copy = [];
    replans = 0;
  });
  afterEach(async () => {
    await Promise.all(schedulers.splice(0).map((s) => s.stop()));
  });

  /** Autopilot not armed: the check does not depend on it. Ships here have no task row. */
  const build = (): AnomalyScheduler => {
    const state = new AutopilotState();
    const s = new AnomalyScheduler({
      state,
      repo,
      checker: new AnomalyChecker(clock, state, new MarketIntelRepo(pool, clock), new EventLog(pool, clock), null, new ShipTaskRepo(pool, clock)),
      webhook: null,
      events: new EventLog(pool, clock),
      clock,
      knobs: new KnobRepo(pool),
      tasks: new ShipTaskRepo(pool, clock),
      gameClients: fakeGameClients({ getShips: () => (copy instanceof Error ? Promise.reject(copy) : Promise.resolve(copy)) }),
      intervalMs: 3_600_000,
      onAnomalyRecorded: () => {
        replans++;
      },
    });
    schedulers.push(s);
    return s;
  };

  const found = async () => (await repo.listSince(new Date(0), 100)).filter((a) => a.type === "ship_condition_low");
  const setThreshold = (value: number) => new KnobRepo(pool).set("anomaly.shipConditionPercent", value);

  it("names the ship, the worst part and its value, once", async () => {
    copy = [ship("S-1", { frame: 0.92, reactor: 0.45, engine: 0.419 }), ship("S-2", { frame: 1, reactor: 1, engine: 1 })];
    const scheduler = build();
    await scheduler.forceTick();
    clock.advance(60_000);
    await scheduler.forceTick();
    expect((await found()).map((a) => [a.dedupeKey, a.detail])).toEqual([
      ["ship_condition_low:S-1", { shipSymbol: "S-1", part: "engine", conditionPercent: 41, thresholdPercent: 50 }],
    ]);
  });

  it("includes a manual ship", async () => {
    await pool.query("INSERT INTO ship_task (ship_symbol, phase, updated_at, manual) VALUES ('S-1', 'IDLE', $1, TRUE)", [clock.now()]);
    copy = [ship("S-1", { frame: 0.1 })];
    await build().forceTick();
    expect(await found()).toHaveLength(1);
  });

  it("exactly at the threshold is not under it, a hair below is", async () => {
    await setThreshold(29);
    copy = [ship("S-1", { frame: 0.29 }), ship("S-2", { reactor: 0.2899 })];
    await build().forceTick();
    expect((await found()).map((a) => [a.dedupeKey, a.detail.conditionPercent])).toEqual([["ship_condition_low:S-2", 28]]);
  });

  it("is off at threshold 0, even for a part at 0", async () => {
    await setThreshold(0);
    copy = [ship("S-1", { engine: 0 })];
    await build().forceTick();
    expect(await found()).toEqual([]);
  });

  it("raises nothing for a ship whose copy carries no condition", async () => {
    copy = [ship("S-1"), { ...ship("S-2"), frame: { symbol: "FRAME_DRONE" }, engine: {} }];
    await build().forceTick();
    expect(await found()).toEqual([]);
  });

  it("a repaired ship raises it no more, and an unread copy raises nothing", async () => {
    copy = [ship("S-1", { frame: 0.4 })];
    const scheduler = build();
    await scheduler.forceTick();
    clock.advance(16 * 60_000);
    copy = new Error("copy unread");
    await scheduler.forceTick();
    copy = [ship("S-1", { frame: 1 })];
    await scheduler.forceTick();
    expect(await found()).toHaveLength(1);
  });

  it("repeats only after the cooldown, however the value flaps", async () => {
    const scheduler = build();
    for (const frame of [0.49, 0.51, 0.49]) {
      copy = [ship("S-1", { frame })];
      await scheduler.forceTick();
      clock.advance(60_000);
    }
    expect(await found()).toHaveLength(1);
    clock.advance(15 * 60_000);
    await scheduler.forceTick();
    expect(await found()).toHaveLength(2);
  });

  it("asks for no replan: no ship changes its work because of it", async () => {
    copy = [ship("S-1", { frame: 0.1 })];
    await build().forceTick();
    expect([(await found()).length, replans]).toEqual([1, 0]);
  });
});
