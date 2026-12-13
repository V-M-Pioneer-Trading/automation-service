import type { Pool } from "pg";
import { COPY_ABSENT_LOG_INTERVAL_MS, COPY_CHECK_INTERVAL_MS, CopyReconciler } from "../copyReconcile";
import { createPool, migrate } from "../db";
import { EventLog } from "../eventLog";
import { UpstreamCallError, type CopyStatus } from "../gameClients";
import { KnobRepo } from "../knobs";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { fakeGameClients } from "../testSupport/fakeGameClients";
import { resetDatabase } from "../testSupport/resetDatabase";

/**
 * The reconcile clock (meta#297). A stub agent-service holds `lastReconciledAt`
 * and `startedAt`; a fake clock moves one check (60 s) per step. The rule under
 * test: the only thing that sends a reconcile is this check, on start or on
 * the operator's period, never twice for one period.
 */

const MINUTE = 60_000;
const T0 = new Date("2026-01-01T00:00:00Z");

describe("copy reconcile check", () => {
  let pool: Pool;
  let clock: FakeClock;
  let knobs: KnobRepo;
  let events: EventLog;
  let reconciler: CopyReconciler;
  /** Minutes since T0 at which a reconcile was sent. */
  let sentAt: number[];
  /** Minutes at which a reconcile was tried, failed or not. */
  let triedAt: number[];
  /** What agent-service stamps as `lastReconciledAt` on a reconcile; `null` stamps nothing. */
  let stamp: (() => string) | null;
  let copy: { last: string | null; startedAt: string; reconciling: boolean; absent: boolean; failReconcile: boolean };
  let reconcileCalls: jest.Mock;

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });
  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await resetDatabase(pool);
    clock = new FakeClock(T0);
    knobs = new KnobRepo(pool);
    events = new EventLog(pool, clock);
    sentAt = [];
    triedAt = [];
    stamp = () => clock.now().toISOString();
    copy = { last: null, startedAt: T0.toISOString(), reconciling: false, absent: false, failReconcile: false };
    const gone = () =>
      new UpstreamCallError("GET /copy: 404", "malformed", "GET /copy: 404", { status: 404 });
    reconcileCalls = jest.fn(() => {
      triedAt.push((clock.now().getTime() - T0.getTime()) / MINUTE);
      if (copy.absent) return Promise.reject(gone());
      if (copy.failReconcile) return Promise.reject(new UpstreamCallError("POST /copy/reconcile: 502", "unavailable", "POST /copy/reconcile: 502", { status: 502 }));
      sentAt.push((clock.now().getTime() - T0.getTime()) / MINUTE);
      if (stamp !== null) copy.last = stamp();
      return Promise.resolve({ lastReconciledAt: copy.last ?? "" });
    });
    reconciler = new CopyReconciler({
      clients: fakeGameClients({
        getCopyStatus: () =>
          copy.absent
            ? Promise.reject(gone())
            : Promise.resolve<CopyStatus>({ lastReconciledAt: copy.last, reconciling: copy.reconciling, startedAt: copy.startedAt, latestDifferenceId: 0 }),
        reconcileCopy: reconcileCalls as never,
      }),
      knobs,
      events,
      clock,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  /** One check now, then one per simulated minute for `minutes` minutes. */
  const run = async (minutes: number, each?: (minute: number) => Promise<void> | void) => {
    await reconciler.forceTick();
    for (let m = 1; m <= minutes; m++) {
      clock.advance(MINUTE);
      await each?.(m);
      await reconciler.forceTick();
    }
  };

  const setKnob = (value: number) => knobs.set("reconcile.intervalMinutes", value);

  it("checks once a minute, a fixed constant and not a knob", () => {
    expect(COPY_CHECK_INTERVAL_MS).toBe(60_000);
  });

  it("reconciles at the first check when no copy has ever been reconciled, then every 5 minutes by default", async () => {
    await run(11);
    expect(sentAt).toEqual([0, 5, 10]);
  });

  it("follows the knob: every 2 minutes at 2", async () => {
    await setKnob(2);
    await run(7);
    expect(sentAt).toEqual([0, 2, 4, 6]);
  });

  it("with the knob at 0 sends the start reconcile and then never fires in an hour", async () => {
    await setKnob(0);
    await run(60);
    expect(sentAt).toEqual([0]);
  });

  it("sends nothing when the knob is 0 and the copy was reconciled since agent-service started", async () => {
    await setKnob(0);
    copy.last = T0.toISOString();
    await run(120);
    expect(reconcileCalls).not.toHaveBeenCalled();
  });

  it("never fires twice for one period, whatever the number of checks or restarts of this service", async () => {
    await run(2);
    // A restart of this service is a new check object reading the same copy.
    reconciler = new CopyReconciler({
      clients: fakeGameClients({
        getCopyStatus: () => Promise.resolve<CopyStatus>({ lastReconciledAt: copy.last, reconciling: false, startedAt: copy.startedAt, latestDifferenceId: 0 }),
        reconcileCopy: reconcileCalls as never,
      }),
      knobs,
      events,
      clock,
    });
    await reconciler.forceTick();
    await reconciler.forceTick();
    expect(sentAt).toEqual([0]);
  });

  it("takes a knob change from the next period, not the current one", async () => {
    await setKnob(5);
    await run(12, async (m) => {
      if (m === 3) await setKnob(10); // 5 would fire at minute 5; 10 holds it to minute 10
    });
    expect(sentAt).toEqual([0, 10]);
  });

  it("switches the timer off from a knob change to 0 without a restart", async () => {
    await run(2);
    await setKnob(0);
    await run(30);
    expect(sentAt).toEqual([0]);
  });

  it("reconciles within one check after agent-service restarted, also with the knob at 0", async () => {
    await setKnob(0);
    await run(3);
    expect(sentAt).toEqual([0]);
    copy.startedAt = clock.now().toISOString(); // restarted after the last reconcile
    clock.advance(MINUTE);
    await reconciler.forceTick();
    expect(sentAt).toEqual([0, 4]);
    await run(10);
    expect(sentAt).toEqual([0, 4]);
  });

  it("starts the period again from a reconcile that happened elsewhere (the button)", async () => {
    await run(10, (m) => {
      if (m === 4) copy.last = clock.now().toISOString(); // a press at minute 4
    });
    expect(sentAt).toEqual([0, 9]);
  });

  it("fires once per period when this host's clock is ahead of agent-service's by more than the period", async () => {
    stamp = () => new Date(clock.now().getTime() - 10 * MINUTE).toISOString(); // agent-service stamps ten minutes in the past
    await run(11);
    expect(sentAt).toEqual([0, 5, 10]);
  });

  it("fires once per period when agent-service's timestamp cannot be read, never at every check", async () => {
    stamp = () => "not a date";
    await run(11);
    expect(sentAt).toEqual([0, 5, 10]);
  });

  it("sends at most one start reconcile per agent-service start, however long its answer stays stale", async () => {
    await setKnob(0);
    stamp = null; // agent-service never records the reconcile, so the start rule stays true there
    await run(30);
    expect(sentAt).toEqual([0]);
    copy.startedAt = clock.now().toISOString(); // a new start
    await run(5);
    expect(sentAt).toEqual([0, 30]);
  });

  it("does not send while a reconcile is already running", async () => {
    copy.reconciling = true;
    await run(10);
    expect(reconcileCalls).not.toHaveBeenCalled();
  });

  it("reads an agent-service without the copy routes as absent: no reconcile, no event, one log an hour", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = jest.spyOn(console, "error").mockImplementation(() => undefined);
    copy.absent = true;
    await run(120);
    expect(reconcileCalls).not.toHaveBeenCalled();
    expect(await events.list(10)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(Math.floor((120 * MINUTE) / COPY_ABSENT_LOG_INTERVAL_MS) + 1);
    expect(error).not.toHaveBeenCalled();
    // And it recovers by itself once the routes appear.
    copy.absent = false;
    clock.advance(MINUTE);
    await reconciler.forceTick();
    expect(sentAt).toHaveLength(1);
  });

  describe("a failed reconcile", () => {
    beforeEach(() => {
      jest.spyOn(console, "error").mockImplementation(() => undefined);
      copy.failReconcile = true;
    });

    it("spaces the attempts 1, 2, 4, 8, then 15 minutes", async () => {
      await run(31);
      expect(triedAt).toEqual([0, 1, 3, 7, 15, 30]);
    });

    it("starts the spacing over after a success", async () => {
      await run(7);
      expect(triedAt).toEqual([0, 1, 3, 7]);
      copy.failReconcile = false;
      await run(8); // minutes 8 to 15: the next attempt is due at 15 and succeeds
      expect(sentAt).toEqual([15]);
      copy.failReconcile = true;
      copy.startedAt = new Date(clock.now().getTime() + 30_000).toISOString(); // a start after the last reconcile: due at once
      await run(3);
      expect(triedAt.slice(-3)).toEqual([15, 16, 18]); // a first failure waits 1 minute again, then 2
    });

    it("is one attempt per check, never a tight loop", async () => {
      await reconciler.forceTick();
      expect(reconcileCalls).toHaveBeenCalledTimes(1);
      await run(4);
      expect(reconcileCalls).toHaveBeenCalledTimes(3); // minutes 0, 1 and 3: the checks between wait out the backoff
    });

    it("records one event for the spell, not one per minute, and the next check succeeds when agent-service is back", async () => {
      await run(4);
      expect((await events.list(10)).map((e) => e.type)).toEqual(["copy_reconcile_error"]);
      copy.failReconcile = false;
      clock.advance(3 * MINUTE); // the backoff after the third failure ends at minute 7
      await reconciler.forceTick();
      expect(sentAt).toEqual([7]);
    });
  });
});
