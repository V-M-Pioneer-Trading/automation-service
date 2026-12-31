import { databaseUrl } from "../testSupport/databaseUrl";
import type { Pool, PoolClient } from "pg";
import { createPool } from "../db";
import { DispatchLock } from "../dispatchLock";

/**
 * The scheduler's own re-entrancy guard is an in-memory boolean: it stops one
 * process overlapping itself and says nothing about a second replica. Two
 * replicas both driving one ship each dispatch their own purchase, and the
 * reserve-floor check that cleared the trip only accounted for one of them.
 */
describe("DispatchLock", () => {
  let pool: Pool;

  beforeAll(() => {
    pool = createPool(databaseUrl());
  });

  afterAll(async () => {
    await pool.end();
  });

  it("lets exactly one holder in, and hands over once it is released", async () => {
    const first = new DispatchLock(pool, "dispatch:SHIP-1");
    const second = new DispatchLock(pool, "dispatch:SHIP-1");

    expect(await first.acquire()).toBe(true);
    expect(await second.acquire()).toBe(false); // the standby replica
    expect(second.held).toBe(false);

    // Re-acquiring is a pass, so a holder can call this every tick.
    expect(await first.acquire()).toBe(true);

    await first.release();
    expect(await second.acquire()).toBe(true); // the standby takes over
    await second.release();
  });

  it("does not make two different ships wait on each other", async () => {
    const one = new DispatchLock(pool, "dispatch:SHIP-1");
    const two = new DispatchLock(pool, "dispatch:SHIP-2");

    expect(await one.acquire()).toBe(true);
    expect(await two.acquire()).toBe(true);

    await Promise.all([one.release(), two.release()]);
  });

  it("is safe to release when it was never held", async () => {
    const lock = new DispatchLock(pool, "dispatch:SHIP-3");
    await expect(lock.release()).resolves.toBeUndefined();
    expect(lock.held).toBe(false);
  });

  /**
   * The lock is session-level rather than a lease row with an expiry, so a
   * process that dies releases it instead of wedging the fleet until a
   * timeout none of its survivors can shorten. That behaviour is Postgres's
   * own and is not re-tested here; what is worth pinning is the consequence
   * for shutdown, since the lock holds a pooled connection checked out.
   */
  it("returns its connection to the pool on release, so a shutdown can drain", async () => {
    const lock = new DispatchLock(pool, "dispatch:SHIP-4");
    expect(await lock.acquire()).toBe(true);
    await lock.release();

    // With the connection still checked out, `pool.end()` would wait on it
    // forever — which is why FleetScheduler.stop() releases the lock rather
    // than leaving it to process exit.
    const drained = createPool(databaseUrl());
    const short = new DispatchLock(drained, "dispatch:SHIP-5");
    await short.acquire();
    await short.release();
    await expect(drained.end()).resolves.toBeUndefined();
  });
});

/** meta#424: the lock's connection can fail, and the lock must neither leak into the pool nor be believed once gone. */
describe("DispatchLock on a failing connection (meta#424)", () => {
  let pool: Pool;
  let admin: Pool;
  const crashes: unknown[] = [];
  const onCrash = (err: unknown) => crashes.push(err);

  beforeAll(() => {
    process.on("uncaughtException", onCrash);
    admin = createPool(databaseUrl());
  });
  beforeEach(() => {
    pool = createPool(databaseUrl());
    crashes.length = 0;
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await pool.end();
  });
  afterAll(async () => {
    process.off("uncaughtException", onCrash);
    await admin.end();
  });

  /** Acquires through `pool`, handing back the session the lock took. */
  const acquired = async (lock: DispatchLock): Promise<{ client: PoolClient; pid: number }> => {
    const taken: PoolClient[] = [];
    pool.once("acquire", (c: PoolClient) => {
      taken.push(c);
    });
    expect(await lock.acquire()).toBe(true);
    const { rows } = await taken[0].query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    return { client: taken[0], pid: rows[0].pid };
  };
  const kill = async (pid: number) => {
    await admin.query("SELECT pg_terminate_backend($1)", [pid]);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 200);
    });
  };

  it("destroys the session when the unlock query fails, so the lock is free", async () => {
    const lock = new DispatchLock(pool, "dispatch:424-unlock");
    const { client } = await acquired(lock);
    jest.spyOn(client, "query").mockRejectedValue(new Error("unlock failed") as never);
    await lock.release();
    expect(pool.totalCount).toBe(0); // gone, not back in the pool
    const other = new DispatchLock(admin, "dispatch:424-unlock");
    expect(await other.acquire()).toBe(true);
    await other.release();
  });

  it("survives a killed session, says it no longer holds the lock, and takes it again", async () => {
    const lock = new DispatchLock(pool, "dispatch:424-kill");
    const { pid } = await acquired(lock);
    await kill(pid);
    expect(crashes).toEqual([]);
    expect(lock.held).toBe(false);
    expect(await lock.confirm()).toBe(false);
    expect(await lock.acquire()).toBe(true);
    await lock.release();
  });

  it("does not believe it holds a lock another instance took after the kill", async () => {
    const lock = new DispatchLock(pool, "dispatch:424-other");
    const other = new DispatchLock(admin, "dispatch:424-other");
    const { pid } = await acquired(lock);
    await kill(pid);
    expect(await other.acquire()).toBe(true);
    expect(await lock.acquire()).toBe(false);
    await other.release();
  });

  it("asks the session itself: one that stops answering is dropped though no error event came", async () => {
    const lock = new DispatchLock(pool, "dispatch:424-ping");
    const { client } = await acquired(lock);
    jest.spyOn(client, "query").mockRejectedValue(new Error("read ETIMEDOUT") as never);
    expect(await lock.confirm()).toBe(false);
    expect(lock.held).toBe(false);
    expect(pool.totalCount).toBe(0);
  });

  it("survives a killed idle session and a killed transaction between two queries", async () => {
    const client = await pool.connect();
    const idle = await pool.connect();
    const pidOf = async (c: PoolClient) => (await c.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    const [busyPid, idlePid] = [await pidOf(client), await pidOf(idle)];
    idle.release();
    await client.query("BEGIN");
    await kill(busyPid);
    await kill(idlePid);
    expect(crashes).toEqual([]);
    await expect(client.query("SELECT 1")).rejects.toThrow();
    client.release(true);
  });
});
