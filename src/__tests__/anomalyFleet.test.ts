import type { Pool } from "pg";
import { AnomalyChecker, AnomalyRepo } from "../anomaly";
import type { AnomalyType } from "../anomaly";
import { AnomalyScheduler } from "../anomalyScheduler";
import { AutopilotState } from "../autopilotState";
import { createPool, migrate } from "../db";
import { EventLog } from "../eventLog";
import type { ShipSnapshot } from "../gameClients";
import { KnobRepo } from "../knobs";
import { MarketIntelRepo } from "../marketIntelRepo";
import { MetricsRepo } from "../metrics";
import { ShipTaskRepo } from "../shipTaskRepo";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { fakeGameClients } from "../testSupport/fakeGameClients";
import { resetDatabase } from "../testSupport/resetDatabase";
import type { WebhookDelivery } from "../webhookDelivery";

/**
 * The anomaly tick checks every ship of the stored copy (meta#198): the
 * fleet-wide checks once, `ship_idle` and `consecutive_failures` per ship.
 */

const ship = (symbol: string): ShipSnapshot => ({
  symbol,
  nav: { systemSymbol: "X1-S", waypointSymbol: "X1-S-A", status: "DOCKED", route: {} as ShipSnapshot["nav"]["route"] },
  cooldown: { expiration: null },
  fuel: { current: 10, capacity: 10 },
  cargo: { units: 0, capacity: 10, inventory: [] },
});

describe("anomaly tick over a fleet", () => {
  let pool: Pool;
  let clock: FakeClock;
  let state: AutopilotState;
  let repo: AnomalyRepo;
  let copy: ShipSnapshot[] | Error;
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
    state = new AutopilotState();
    state.arm("live");
    repo = new AnomalyRepo(pool, clock);
    copy = [];
  });
  afterEach(async () => {
    await Promise.all(schedulers.splice(0).map((s) => s.stop()));
  });

  const build = (webhook: WebhookDelivery | null = null): AnomalyScheduler => {
    const s = new AnomalyScheduler({
      state,
      repo,
      checker: new AnomalyChecker(clock, state, new MarketIntelRepo(pool, clock), new EventLog(pool, clock), new MetricsRepo(pool, clock)),
      webhook,
      events: new EventLog(pool, clock),
      clock,
      knobs: new KnobRepo(pool),
      tasks: new ShipTaskRepo(pool, clock),
      gameClients: fakeGameClients({ getShips: () => (copy instanceof Error ? Promise.reject(copy) : Promise.resolve(copy)) }),
      intervalMs: 3_600_000,
    });
    schedulers.push(s);
    return s;
  };

  const row = (symbol: string, opts: { mining?: boolean; manual?: boolean; failures?: number } = {}) =>
    pool.query(
      `INSERT INTO ship_task (ship_symbol, phase, asteroid_waypoint, updated_at, manual, failure_count)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [symbol, opts.mining === true ? "SURVEY" : "IDLE", opts.mining === true ? "X1-BELT" : null, clock.now(), opts.manual ?? false, opts.failures ?? 0]
    );

  const keys = async () => (await repo.listSince(new Date(0), 100)).map((a) => a.dedupeKey).sort();

  it("a stuck ship is reported; a pool ship idle for hours and a manual ship are not", async () => {
    copy = [ship("S-1"), ship("S-2"), ship("S-3")];
    await row("S-1", { mining: true });
    await row("S-2");
    await row("S-3", { mining: true, manual: true });
    clock.advance(24 * 3_600_000);
    await build().forceTick();
    expect(await keys()).toEqual(["ship_idle:S-1"]);
  });

  it("a ship still in a flight the row does not record is not idle until it has landed and the threshold passed again (meta#191)", async () => {
    const landsAt = new Date(clock.now().getTime() + 2 * 3_600_000);
    const flying = ship("S-1");
    flying.nav.status = "IN_TRANSIT";
    flying.nav.route = { arrival: landsAt.toISOString() };
    copy = [flying];
    await row("S-1", { mining: true });
    const s = build();
    clock.advance(3_600_000);
    await s.forceTick();
    expect(await keys()).toEqual([]);
    clock.advance(3_600_000 + 5 * 60_000);
    await s.forceTick();
    expect(await keys()).toEqual([]); // landed five minutes ago: under the threshold
    flying.nav.status = "IN_ORBIT"; // the copy now shows it landed; the landing time still counts
    await s.forceTick();
    expect(await keys()).toEqual([]);
    clock.advance(6 * 60_000); // eleven minutes after landing, threshold ten
    await s.forceTick();
    expect(await keys()).toEqual(["ship_idle:S-1"]);
  });

  it("consecutive_failures is raised for a ship that is not the first", async () => {
    copy = [ship("S-1"), ship("S-2")];
    await row("S-1", { mining: true });
    await row("S-2", { mining: true, failures: 50 });
    await build().forceTick();
    expect(await keys()).toEqual(["consecutive_failures:S-2"]);
  });

  it("a ship with no row, or outside the copy, gets no per-ship check", async () => {
    copy = [ship("S-1")];
    await row("S-2", { mining: true, failures: 50 });
    clock.advance(24 * 3_600_000);
    await build().forceTick();
    expect(await keys()).toEqual([]);
  });

  it("a failed copy read skips the per-ship checks only: fleet-wide anomalies and redelivery still run", async () => {
    copy = new Error("copy not filled");
    await new EventLog(pool, clock).append("repeated_denied_tripped", { shipSymbol: "S-1" });
    const stale = await repo.record({ type: "earlier" as AnomalyType, dedupeKey: "earlier", detail: {} });
    const deliver = jest.fn(() => Promise.resolve({ delivered: true, rateLimited: false }));
    await build({ deliver } as unknown as WebhookDelivery).forceTick();
    expect(await keys()).toEqual(["earlier", "repeated_denied:S-1"]);
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ id: stale.id }), expect.anything());
  });
});
