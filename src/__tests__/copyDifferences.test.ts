import type { Pool } from "pg";
import { AnomalyRepo, type AnomalyChecker } from "../anomaly";
import { AnomalyScheduler } from "../anomalyScheduler";
import { AutopilotState } from "../autopilotState";
import { CopyDifferenceCursor, CopyDifferenceSource } from "../copyDifferences";
import { createPool, migrate } from "../db";
import { EventLog } from "../eventLog";
import { UpstreamCallError, type CopyDifference, type CopyStatus } from "../gameClients";
import { KnobRepo } from "../knobs";
import { ShipTaskRepo } from "../shipTaskRepo";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { fakeGameClients } from "../testSupport/fakeGameClients";
import { resetDatabase } from "../testSupport/resetDatabase";

/**
 * agent-service's reconcile differences become `copy_difference` anomalies
 * (meta#297) through the anomaly tick, so dedupe and the digest work as for
 * every other type. The cursor is the subject: it must neither lose nor
 * re-raise a difference across a restart or the dedupe cooldown, and the first
 * start after the deploy must not flood.
 */

const diff = (id: number, subject: string, fields: string[], kind: CopyDifference["kind"] = "ship"): CopyDifference => ({
  id,
  detectedAt: "2026-01-01T00:00:00.000Z",
  kind,
  subject,
  fields,
});

describe("copy differences as anomalies", () => {
  let pool: Pool;
  let clock: FakeClock;
  let repo: AnomalyRepo;
  let stub: { rows: CopyDifference[]; latest: number; down: UpstreamCallError | null; readError: UpstreamCallError | null };
  let differencesCalls: number[];
  let reconcileCalls: jest.Mock;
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
    stub = { rows: [], latest: 0, down: null, readError: null };
    differencesCalls = [];
    reconcileCalls = jest.fn();
  });

  afterEach(async () => {
    await Promise.all(schedulers.splice(0).map((s) => s.stop()));
  });

  /** A new scheduler is a restart: nothing is kept in memory, the cursor is the database's. */
  const boot = (): AnomalyScheduler => {
    const clients = fakeGameClients({
      getCopyStatus: () =>
        stub.down !== null
          ? Promise.reject(stub.down)
          : Promise.resolve<CopyStatus>({ lastReconciledAt: null, reconciling: false, startedAt: "2026-01-01T00:00:00Z", latestDifferenceId: stub.latest }),
      getCopyDifferences: (after: number) => {
        differencesCalls.push(after);
        if (stub.readError !== null) return Promise.reject(stub.readError);
        return Promise.resolve(stub.rows.filter((d) => d.id > after).slice(0, 100));
      },
      reconcileCopy: reconcileCalls as never,
    });
    const scheduler = new AnomalyScheduler({
      state: new AutopilotState(),
      repo,
      checker: { runFleetChecks: () => Promise.resolve([]), runShipChecks: () => [] } as unknown as AnomalyChecker,
      webhook: null,
      events: new EventLog(pool, clock),
      clock,
      knobs: new KnobRepo(pool),
      tasks: new ShipTaskRepo(pool, clock),
      gameClients: null,
      intervalMs: 3_600_000,
      copyDifferences: new CopyDifferenceSource(clients, new CopyDifferenceCursor(pool)),
    });
    schedulers.push(scheduler);
    return scheduler;
  };

  const anomalies = () => repo.listSince(new Date(0), 1000);

  it("raises exactly one anomaly naming the ship and the field, and none on the next tick", async () => {
    const scheduler = boot();
    await scheduler.forceTick(); // first start: initialises the cursor at agent-service's newest id
    stub.rows = [diff(1, "SHIP-1", ["cargo"])];
    stub.latest = 1;

    await scheduler.forceTick();
    const found = await anomalies();
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      type: "copy_difference",
      dedupeKey: "copy_difference:ship:SHIP-1:cargo",
      detail: { kind: "ship", subject: "SHIP-1", fields: ["cargo"], differenceId: 1, detectedAt: "2026-01-01T00:00:00.000Z" },
    });

    await scheduler.forceTick();
    expect(await anomalies()).toHaveLength(1);
  });

  it("starts at agent-service's newest id on the first boot: older differences raise nothing", async () => {
    stub.rows = [diff(1, "SHIP-1", ["cargo"]), diff(2, "SHIP-2", ["fuel"])];
    stub.latest = 2;
    const scheduler = boot();
    await scheduler.forceTick();
    await scheduler.forceTick();
    expect(await anomalies()).toEqual([]);
    expect(differencesCalls.every((after) => after === 2)).toBe(true); // nothing before the newest id is read
    expect(await new CopyDifferenceCursor(pool).get()).toBe(2);
  });

  it("does not re-raise a row the dedupe cooldown suppressed after a restart", async () => {
    await boot().forceTick();
    stub.rows = [diff(1, "SHIP-1", ["cargo"]), diff(2, "SHIP-1", ["cargo"])]; // same ship, same fields: the second is suppressed
    stub.latest = 2;
    await boot().forceTick();
    expect(await anomalies()).toHaveLength(1);

    clock.advance(60 * 60_000); // well past the cooldown: a lost cursor would raise both again
    await boot().forceTick();
    expect(await anomalies()).toHaveLength(1);
    expect(await new CopyDifferenceCursor(pool).get()).toBe(2);
  });

  it("keys on the sorted field set: another set of fields on the same ship raises its own anomaly, the same set does not", async () => {
    await boot().forceTick();
    stub.rows = [
      diff(1, "SHIP-1", ["fuel", "cargo"]),
      diff(2, "SHIP-1", ["cargo", "fuel"]), // same set in another order: deduped
      diff(3, "SHIP-1", ["cargo"]), // another set: its own anomaly
      diff(4, "SHIP-2", ["cargo"]), // another ship: its own anomaly
    ];
    stub.latest = 4;
    await boot().forceTick();
    const found = await anomalies();
    expect(found.map((a) => a.dedupeKey).sort()).toEqual([
      "copy_difference:ship:SHIP-1:cargo",
      "copy_difference:ship:SHIP-1:cargo,fuel",
      "copy_difference:ship:SHIP-2:cargo",
    ]);
  });

  it("does not lose a row that arrives while this service is down", async () => {
    await boot().forceTick();
    stub.rows = [diff(1, "SHIP-1", ["cargo"])];
    stub.latest = 1;
    await boot().forceTick(); // restart after the reconcile found it
    expect((await anomalies()).map((a) => a.detail.subject)).toEqual(["SHIP-1"]);
  });

  it("walks every page of a large backlog, in order", async () => {
    await boot().forceTick();
    stub.rows = Array.from({ length: 250 }, (_, i) => diff(i + 1, `SHIP-${String(i + 1)}`, ["cargo"]));
    stub.latest = 250;
    await boot().forceTick();
    expect(await anomalies()).toHaveLength(250);
    expect(differencesCalls).toEqual([0, 100, 200]);
    expect(await new CopyDifferenceCursor(pool).get()).toBe(250);
  });

  it("resets the cursor when agent-service's newest id is below it (its table was recreated)", async () => {
    stub.latest = 50;
    await boot().forceTick();
    expect(await new CopyDifferenceCursor(pool).get()).toBe(50);
    stub.latest = 3; // recreated, and three rows since
    stub.rows = [diff(1, "SHIP-1", ["cargo"])];
    await boot().forceTick();
    expect(await new CopyDifferenceCursor(pool).get()).toBe(3);
    expect(await anomalies()).toEqual([]);
    stub.rows = [diff(4, "SHIP-2", ["fuel"])];
    stub.latest = 4;
    await boot().forceTick();
    expect((await anomalies()).map((a) => a.detail.subject)).toEqual(["SHIP-2"]);
  });

  it.each([
    ["absent (404)", new UpstreamCallError("404", "malformed", "GET /copy: 404", { status: 404 })],
    ["without a copy yet (503)", new UpstreamCallError("503", "unavailable", "GET /copy: 503", { status: 503 })],
  ])("skips the tick silently when agent-service is %s", async (_name, err) => {
    const error = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const scheduler = boot();
    await scheduler.forceTick();
    stub.down = err;
    await scheduler.forceTick();
    expect(await anomalies()).toEqual([]);
    expect(await new EventLog(pool, clock).list(10)).toEqual([]);
    expect(error).not.toHaveBeenCalled();
    stub.down = null;
    error.mockRestore();
  });

  it("logs a failing read of the rows once per spell and keeps the cursor where it was", async () => {
    const error = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const scheduler = boot();
    await scheduler.forceTick();
    stub.rows = [diff(1, "SHIP-1", ["cargo"])];
    stub.latest = 1;
    stub.readError = new UpstreamCallError("500", "unavailable", "GET /copy/differences: 500", { status: 500 });
    await scheduler.forceTick();
    await scheduler.forceTick();
    await scheduler.forceTick();
    expect(error).toHaveBeenCalledTimes(1);
    expect(await new CopyDifferenceCursor(pool).get()).toBe(0);
    stub.readError = null;
    await scheduler.forceTick();
    expect(await anomalies()).toHaveLength(1);
    error.mockRestore();
  });

  it("sends no reconcile, however many differences, anomalies or failures it meets", async () => {
    await boot().forceTick();
    stub.rows = Array.from({ length: 5 }, (_, i) => diff(i + 1, `SHIP-${String(i + 1)}`, ["cargo"]));
    stub.latest = 5;
    await boot().forceTick();
    stub.down = new UpstreamCallError("500", "unavailable", "GET /copy: 500", { status: 500 });
    await boot().forceTick();
    expect(await anomalies()).toHaveLength(5);
    expect(reconcileCalls).not.toHaveBeenCalled();
  });
});
