import type { Pool } from "pg";
import { ContractRepo, type ContractRecord, type ContractStatus } from "../contractRepo";
import type { FakeClients } from "../testSupport/fakeGameClients";
import { discoverAndEvaluateContracts } from "../contractDiscovery";
import type { Contract, ShipSnapshot } from "../gameClients";
import type { EventLog } from "../eventLog";
import type { Planner } from "../planner";
import { createPool, migrate } from "../db";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { resetDatabase } from "../testSupport/resetDatabase";

/** meta#279: the units owed on a known accepted contract follow the game's `unitsFulfilled`, never up, never on assigned rows. */
describe("contract refresh from the game's unitsFulfilled (meta#279)", () => {
  let pool: Pool;
  let repo: ContractRepo;

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDatabase(pool);
    repo = new ContractRepo(pool, new FakeClock(new Date("2026-01-01T00:00:00Z")));
  });

  const record = (id: string, status: ContractStatus, unitsRequired: number): Promise<void> => {
    const r: ContractRecord = {
      contractId: id,
      tradeSymbol: "IRON_ORE",
      destinationWaypoint: "X1-TEST-DEST",
      unitsRequired,
      totalPayment: 20000,
      onFulfilled: 19000,
      status,
      expectedProfit: 5000,
      cycleHours: 1,
      travelDistance: 10,
      procurementMarket: "X1-TEST-MARKET", operatorAccepted: false,
    };
    return repo.record(r);
  };

  const offered = (id: string, unitsRequired: number, unitsFulfilled: number, overrides: Partial<Contract> = {}): Contract => ({
    id,
    factionSymbol: "COSMIC",
    type: "PROCUREMENT",
    terms: {
      deadline: "2026-06-01T00:00:00Z",
      payment: { onAccepted: 1000, onFulfilled: 19000 },
      deliver: [{ tradeSymbol: "IRON_ORE", destinationSymbol: "X1-TEST-DEST", unitsRequired, unitsFulfilled }],
    },
    accepted: true,
    fulfilled: false,
    expiration: "2026-07-01T00:00:00Z",
    deadlineToAccept: "2026-02-01T00:00:00Z",
    ...overrides,
  });

  /** Everything every id is already known, so discovery stops at its early return: only the refresh can have run. */
  const discover = (list: Contract[]): Promise<void> =>
    discoverAndEvaluateContracts({
      pool,
      clock: new FakeClock(new Date("2026-01-01T00:00:00Z")),
      contracts: repo,
      events: {} as EventLog,
      clients: { getContracts: () => Promise.resolve(list) } as unknown as FakeClients,
      planner: {} as Planner,
      ship: {} as ShipSnapshot,
      now: new Date("2026-01-01T00:00:00Z"),
      isArmedLive: () => true,
    });

  const row = async (id: string) =>
    (await pool.query<{ status: string; units_required: number; xmin: string }>(
      "SELECT status, units_required, xmin::text FROM contract WHERE contract_id = $1",
      [id]
    )).rows[0];

  it("lowers an accepted row to the game's remaining units, even when nothing is unseen", async () => {
    await record("C-1", "accepted", 20);
    await discover([offered("C-1", 30, 20)]);
    expect(await row("C-1")).toMatchObject({ status: "accepted", units_required: 10 });
  });

  it("never raises the row from a stale snapshot, and writes nothing when nothing changed", async () => {
    await record("C-1", "accepted", 5);
    const before = await row("C-1");
    await discover([offered("C-1", 10, 2)]); // game remaining 8 > row 5
    await discover([offered("C-1", 10, 5)]); // equal
    expect(await row("C-1")).toEqual(before); // same xmin: no row version written
  });

  it("teaches a row from before meta#607 what is paid on fulfilling, once", async () => {
    await record("C-1", "accepted", 20);
    await pool.query("UPDATE contract SET on_fulfilled = NULL");
    const onFulfilled = async () => (await repo.get("C-1"))?.onFulfilled;

    await discover([offered("C-1", 20, 0)]);
    expect(await onFulfilled()).toBe(19000);
    await pool.query("UPDATE contract SET on_fulfilled = 18000");
    await discover([offered("C-1", 20, 0)]);
    expect(await onFulfilled()).toBe(18000);
  });

  it("leaves an assigned row alone even when the game shows deliveries", async () => {
    await record("C-1", "assigned", 30);
    await discover([offered("C-1", 30, 20, { fulfilled: true })]);
    expect(await row("C-1")).toMatchObject({ status: "assigned", units_required: 30 });
  });

  it("leaves another contract's row alone", async () => {
    await record("C-1", "accepted", 20);
    await record("C-2", "accepted", 20);
    await discover([offered("C-1", 30, 25)]);
    expect(await row("C-2")).toMatchObject({ status: "accepted", units_required: 20 });
  });

  it("marks an accepted row fulfilled when the game shows it fulfilled", async () => {
    await record("C-1", "accepted", 20);
    await discover([offered("C-1", 30, 30, { fulfilled: true })]);
    expect((await row("C-1")).status).toBe("fulfilled");
  });

  it("skips an offered contract with no deliverable without error", async () => {
    await record("C-1", "accepted", 20);
    const bare = offered("C-1", 30, 30);
    bare.terms.deliver = [];
    await discover([bare]);
    expect(await row("C-1")).toMatchObject({ status: "accepted", units_required: 20 });
  });

  it("ignores an offered contract with no row", async () => {
    await repo.refreshFromGame([offered("C-9", 30, 20)]);
    expect((await pool.query("SELECT 1 FROM contract")).rowCount).toBe(0);
  });

  describe("claim", () => {
    it("claims an accepted row once and returns it fresh; a second claim gets null", async () => {
      await record("C-1", "accepted", 20);
      const claimed = await repo.claim("C-1");
      expect(claimed).toMatchObject({ contractId: "C-1", unitsRequired: 20, status: "assigned" });
      expect(await repo.claim("C-1")).toBeNull();
    });

    it("does not claim a fulfilled row", async () => {
      await record("C-1", "fulfilled", 0);
      expect(await repo.claim("C-1")).toBeNull();
      expect((await row("C-1")).status).toBe("fulfilled");
    });
  });
});
