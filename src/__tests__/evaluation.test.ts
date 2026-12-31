import request from "supertest";
import type { Express } from "express";
import type { Pool } from "pg";
import { ContractRepo, type ContractRecord } from "../contractRepo";
import { createPool, migrate } from "../db";
import { ShipTaskRepo } from "../shipTaskRepo";
import { FakeClock } from "../testSupport/fakeClock";
import { createTestApp } from "../testSupport/createTestApp";
import { bearer, bearerWithoutScope, machineBearer } from "../testSupport/authTokens";
import { databaseUrl } from "../testSupport/databaseUrl";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Recorded, type Stub } from "../testSupport/stubServers";

// meta#192: Evaluate. A read of stores only: it must make exactly the calls it is allowed, and change nothing.
const NOW = new Date("2026-01-01T00:00:00Z");
const URL_EVAL = "/api/automation/v1/planner/evaluation";
/** Added by one stored read when a contract is accepted (meta#484): which of them can still be delivered. */
const CONTRACTS_CALL = "GET /copy/contracts";
const withContracts = (calls: string[]) => [...calls, CONTRACTS_CALL].sort();

/** The stored copy's side of a contract row. */
const gameContract = (id: string, overrides: { fulfilled?: boolean; deadline?: string } = {}) => ({
  id,
  accepted: true,
  fulfilled: overrides.fulfilled ?? false,
  terms: { deadline: overrides.deadline ?? "2026-02-01T00:00:00Z", payment: { onAccepted: 0, onFulfilled: 0 }, deliver: [] },
});

/** The four reads, and the system's stored markets (meta#394, meta#480), sorted. */
const PINNED_CALLS = [
  "GET /copy/agent", "GET /copy/ships", "GET /systems", "GET /systems/X1/markets", "GET /systems/X1/waypoints",
];

interface Option {
  kind: string;
  target: string;
  creditsPerHour: number;
  differencePercent: number;
}
interface Evaluation {
  shipSymbol: string;
  status: string;
  pinnedKind: string | null;
  current: { kind: string; target: string; creditsPerHour: number | null } | null;
  options: Option[];
  offOptions: Omit<Option, "differencePercent">[];
  proposal: { kind: string; target: string } | null;
}
const evaluationsOf = (res: request.Response): Evaluation[] => (res.body as { evaluations: Evaluation[] }).evaluations;

const waypoint = (symbol: string, type: string, x: number, traits: string[] = []) => ({
  symbol,
  type,
  x,
  y: 0,
  traits: traits.map((t) => ({ symbol: t })),
});
const copyShip = (symbol: string, system = "X1", at = "X1-HOME") => ({
  symbol,
  nav: { systemSymbol: system, waypointSymbol: at, status: "DOCKED", route: { arrival: NOW.toISOString() } },
  cooldown: { expiration: null },
  fuel: { current: 100, capacity: 100 },
  cargo: { units: 0, capacity: 10, inventory: [] },
});

describe("planner evaluation (meta#192)", () => {
  let pool: Pool;
  let upstream: Stub;
  let apps: Express[];
  let clock: FakeClock;
  let copyShips: unknown[];
  let systems: { symbol: string; charted: boolean; connections: string[] }[];
  let copyStatus: number;
  let navStatus: number;
  let gameContracts: unknown[];
  let contractsStatus: number;

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDatabase(pool, { enableScouting: true });
    clock = new FakeClock(NOW);
    copyShips = [copyShip("SHIP-1"), copyShip("SHIP-2"), copyShip("SHIP-3")];
    systems = [{ symbol: "X1", charted: true, connections: [] }];
    copyStatus = 200;
    navStatus = 200;
    gameContracts = [gameContract("C-1")];
    contractsStatus = 200;
    apps = [];
    // One stub answers the three upstreams and records every call, so a test can assert exactly which were made.
    upstream = await startStub((req: Recorded) => {
      if (req.url === "/copy/ships") return copyStatus === 200 ? { status: 200, body: copyShips } : { status: copyStatus, body: "no copy yet" };
      const one = /^\/copy\/ships\/(.+)$/.exec(req.url)?.[1];
      if (one !== undefined) return { status: 200, body: copyShips.find((s) => (s as { symbol: string }).symbol === one) };
      if (req.url === "/copy/contracts") return { status: contractsStatus, body: contractsStatus === 200 ? gameContracts : "no" };
      if (req.url === "/copy/agent") return { status: 200, body: { credits: 1_000_000 } };
      if (req.url === "/systems") return navStatus !== 200 ? { status: navStatus, body: "x" } : { status: 200, body: { data: systems, total: systems.length } };
      if (req.url === "/systems/X1/waypoints") {
        return {
          status: 200,
          body: { data: [waypoint("X1-HOME", "PLANET", 0, ["MARKETPLACE"]), waypoint("X1-BELT", "ASTEROID_FIELD", 20), waypoint("X1-MARKET", "PLANET", 10, ["MARKETPLACE"])] },
        };
      }
      if (req.url === "/systems/X1/markets" && req.headers.authorization === undefined) {
        return { status: 200, body: { markets: ["X1-HOME", "X1-MARKET"].map((symbol) => ({ symbol, exchange: [{ symbol: "FUEL" }] })) } };
      }
      // meta#394: the stored market row, which only a read without a token may ask for.
      const market = /^\/waypoints\/(X1-HOME|X1-MARKET)\/market$/.exec(req.url)?.[1];
      if (market !== undefined && req.headers.authorization === undefined) {
        return { status: 200, body: { symbol: market, exchange: [{ symbol: "FUEL" }] } };
      }
      return { status: 500, body: { error: { message: "no other call is allowed" } } };
    });
  });
  afterEach(async () => {
    for (const a of apps) {
      await request(a).post("/api/automation/v1/autopilot/abort").set("Authorization", bearer());
      await (a.locals.stopBackgroundSchedulers as () => Promise<void>)();
    }
    await upstream.close();
  });

  const app = (): Express => {
    const a = createTestApp(pool, clock, {
      agentServiceUrl: upstream.url,
      fleetServiceUrl: upstream.url,
      navigationServiceUrl: upstream.url,
      marketServiceUrl: upstream.url,
      schedulerIntervalMs: 100_000,
      replanIntervalMs: 300_000,
    });
    apps.push(a);
    return a;
  };
  const evaluate = (a: Express, ships: string, auth = bearer()) => request(a).get(URL_EVAL).query({ ships }).set("Authorization", auth);
  const calls = () => upstream.calls.map((c) => `${c.method} ${c.url}`);

  const contract = (overrides: Partial<ContractRecord> = {}): ContractRecord => ({
    contractId: "C-1",
    tradeSymbol: "IRON_ORE",
    destinationWaypoint: "X1-MARKET",
    unitsRequired: 30,
    totalPayment: 100_000,
    status: "accepted",
    expectedProfit: 90_000,
    cycleHours: 1,
    travelDistance: 10,
    procurementMarket: "X1-MARKET", operatorAccepted: false,
    ...overrides,
  });
  const snapshot = async () => ({
    tasks: (await pool.query("SELECT * FROM ship_task ORDER BY ship_symbol")).rows,
    events: (await pool.query("SELECT count(*)::int AS n FROM event_log")).rows[0] as { n: number },
    contracts: (await pool.query("SELECT * FROM contract ORDER BY contract_id")).rows,
  });

  it("three ships in one charted system with an accepted contract: three options each, best first, the right differences, nothing written", async () => {
    await new ContractRepo(pool, clock).record(contract());
    const repo = new ShipTaskRepo(pool, clock);
    await repo.getOrCreate("SHIP-1");
    await repo.getOrCreate("SHIP-2");
    await repo.setPin("SHIP-2", "scout");
    const before = await snapshot();

    const res = await evaluate(app(), "SHIP-3,SHIP-1,SHIP-2");

    expect(res.status).toBe(200);
    const evaluations = evaluationsOf(res);
    expect(evaluations.map((e) => e.shipSymbol)).toEqual(["SHIP-3", "SHIP-1", "SHIP-2"]); // the asked order
    for (const e of evaluations) {
      expect(e.status).toBe("evaluated");
      expect(e.options.map((o) => o.kind).sort()).toEqual(["contract", "mining", "scout"]);
      const scores = e.options.map((o) => o.creditsPerHour);
      expect([...scores].sort((a, b) => b - a)).toEqual(scores); // best first
      expect(e.options[0].differencePercent).toBe(0);
      for (const o of e.options) {
        expect(o.differencePercent).toBe(Math.round(((scores[0] - o.creditsPerHour) / scores[0]) * 1000) / 10);
        expect(Object.keys(o).sort()).toEqual(["creditsPerHour", "differencePercent", "kind", "target"]);
      }
      expect(e.options.find((o) => o.kind === "contract")?.target).toBe("C-1");
      expect(e.options.find((o) => o.kind === "mining")?.target).toBe("X1-BELT");
      expect(e.current).toBeNull();
    }
    expect(evaluations[2].pinnedKind).toBe("scout"); // SHIP-2: shown, and the options still list every kind
    expect(evaluations[1].pinnedKind).toBeNull();

    // A read: no task changed, no pin written, no event, no contract touched.
    expect(await snapshot()).toEqual(before);
  });

  it("the three ships cost exactly one getShips, one getAgent, one getKnownSystems and one waypoint read for the charted system", async () => {
    await new ContractRepo(pool, clock).record(contract());
    expect((await evaluate(app(), "SHIP-1,SHIP-2,SHIP-3")).status).toBe(200);
    expect(calls().sort()).toEqual(withContracts(PINNED_CALLS));
  });

  it("a pin costs one stored-ship read and an unpin none, and a later evaluation still costs only the four", async () => {
    const a = app();
    await request(a).post("/api/automation/v1/autopilot/ships/SHIP-1/pin").set("Authorization", bearer()).send({ kind: "mining" });
    await request(a).post("/api/automation/v1/autopilot/ships/SHIP-1/unpin").set("Authorization", bearer()).send({});
    expect(calls()).toEqual(["GET /copy/ships/SHIP-1"]);
    upstream.calls.length = 0;
    await evaluate(a, "SHIP-1");
    expect(calls().sort()).toEqual(PINNED_CALLS);
  });

  it("ships in two systems, one charted: a waypoint read for the charted one only, the other answers system-not-charted", async () => {
    copyShips = [copyShip("SHIP-1"), copyShip("FAR-1", "X9", "X9-HOME")];
    systems = [{ symbol: "X1", charted: true, connections: [] }, { symbol: "X9", charted: false, connections: [] }];
    const res = await evaluate(app(), "FAR-1,SHIP-1");
    expect(evaluationsOf(res).map((e) => [e.shipSymbol, e.status])).toEqual([["FAR-1", "system-not-charted"], ["SHIP-1", "evaluated"]]);
    expect(evaluationsOf(res)[0].options).toEqual([]);
    expect(calls().filter((c) => c.includes("/waypoints")).sort()).toEqual(PINNED_CALLS.slice(4));
  });

  it("every ship in an uncharted system: no waypoint read and no agent read at all", async () => {
    copyShips = [copyShip("FAR-1", "X9", "X9-HOME")];
    systems = [{ symbol: "X9", charted: false, connections: [] }];
    const res = await evaluate(app(), "FAR-1");
    expect(evaluationsOf(res)[0]).toMatchObject({ status: "system-not-charted", options: [], current: null });
    expect(calls().sort()).toEqual(["GET /copy/ships", "GET /systems"]);
  });

  it("a ship in a system the list does not know is not charted either, and never walked", async () => {
    systems = [];
    const res = await evaluate(app(), "SHIP-1");
    expect(evaluationsOf(res)[0].status).toBe("system-not-charted");
    expect(calls().some((c) => c.includes("/waypoints"))).toBe(false);
  });

  it("a manual ship answers manual with no options (and no read it alone would need); an unknown one answers unknown-ship", async () => {
    const repo = new ShipTaskRepo(pool, clock);
    await repo.takeManualControl("SHIP-1");
    const res = await evaluate(app(), "SHIP-1,NOPE-1");
    expect(evaluationsOf(res)).toEqual([
      { shipSymbol: "SHIP-1", status: "manual", pinnedKind: null, current: null, options: [], offOptions: [], stamp: "0", proposal: null, unable: [] },
      { shipSymbol: "NOPE-1", status: "unknown-ship", pinnedKind: null, current: null, options: [], offOptions: [], stamp: "0", proposal: null, unable: [] },
    ]);
    expect(calls().sort()).toEqual(["GET /copy/ships", "GET /systems"]);
  });

  describe("a ship that cannot do a kind (meta#320)", () => {
    const PROBE = { mounts: [], cargo: { units: 0, capacity: 0, inventory: [] } };
    const MINER = { mounts: [{ symbol: "MOUNT_MINING_LASER_II" }, { symbol: "MOUNT_SURVEYOR_I" }] };

    it("a probe lists only scout, with mining and contract as unable, and no kind it cannot do in the options", async () => {
      await new ContractRepo(pool, clock).record(contract());
      copyShips = [{ ...copyShip("PROBE-1"), ...PROBE }, { ...copyShip("SHIP-1"), ...MINER }];
      const [probe, miner] = evaluationsOf(await evaluate(app(), "PROBE-1,SHIP-1"));
      expect(probe.options.map((o) => o.kind)).toEqual(["scout"]);
      expect(probe.options[0].differencePercent).toBe(0); // measured against what is left, not the dropped mining
      expect((probe as Evaluation & { unable: unknown[] }).unable).toEqual([
        { kind: "mining", reason: "cannot mine: no mining mount" },
        { kind: "contract", reason: "cannot do contracts: no cargo hold" },
      ]);
      expect(miner.options.map((o) => o.kind).sort()).toEqual(["contract", "mining", "scout"]);
      expect((miner as Evaluation & { unable: unknown[] }).unable).toEqual([]);
    });

    it("unable is computed for a manual ship, and a pinned probe shows its pin beside the reason", async () => {
      copyShips = [{ ...copyShip("PROBE-1"), ...PROBE }];
      const repo = new ShipTaskRepo(pool, clock);
      await repo.takeManualControl("PROBE-1");
      await repo.setPin("PROBE-1", "mining");
      expect(evaluationsOf(await evaluate(app(), "PROBE-1"))[0]).toMatchObject({
        status: "manual",
        pinnedKind: "mining",
        options: [],
        unable: [{ kind: "mining", reason: "cannot mine: no mining mount" }, { kind: "contract", reason: "cannot do contracts: no cargo hold" }],
      });
    });

    it("unable is computed for a ship in an uncharted system too", async () => {
      copyShips = [{ ...copyShip("FAR-1", "X9", "X9-HOME"), ...PROBE }];
      systems = [{ symbol: "X9", charted: false, connections: [] }];
      expect(evaluationsOf(await evaluate(app(), "FAR-1"))[0]).toMatchObject({ status: "system-not-charted", options: [], unable: [expect.anything(), expect.anything()] });
    });
  });

  it("a manual ship that is pinned still shows its pin", async () => {
    const repo = new ShipTaskRepo(pool, clock);
    await repo.takeManualControl("SHIP-1");
    await repo.setPin("SHIP-1", "contract");
    expect(evaluationsOf(await evaluate(app(), "SHIP-1"))[0]).toMatchObject({ status: "manual", pinnedKind: "contract", options: [] });
  });

  it("a kind with nothing worthwhile is left out: no accepted contract, two options", async () => {
    const res = await evaluate(app(), "SHIP-1");
    expect(evaluationsOf(res)[0].options.map((o) => o.kind).sort()).toEqual(["mining", "scout"]);
  });

  it("scouting switched off and no contract: one option, mining", async () => {
    await pool.query("UPDATE knob SET value = 0 WHERE name = 'scout.creditsPerRefresh'");
    const res = await evaluate(app(), "SHIP-1");
    expect(evaluationsOf(res)[0].options).toEqual([expect.objectContaining({ kind: "mining", differencePercent: 0 })]);
  });

  it("current: the field a mining ship works, scored as the option for that field; no row means null", async () => {
    const repo = new ShipTaskRepo(pool, clock);
    const row = await repo.getOrCreate("SHIP-1");
    await repo.save({ ...row, taskKind: "mining", phase: "SURVEY", asteroidWaypoint: "X1-BELT" });
    const [e] = evaluationsOf(await evaluate(app(), "SHIP-1"));
    const mining = e.options.find((o) => o.kind === "mining");
    expect(e.current).toEqual({ kind: "mining", target: "X1-BELT", creditsPerHour: mining?.creditsPerHour });
  });

  it("current: a contract being worked is scored by its row whatever its status, though the options leave it out", async () => {
    await new ContractRepo(pool, clock).record(contract({ status: "assigned" }));
    const repo = new ShipTaskRepo(pool, clock);
    const row = await repo.getOrCreate("SHIP-1");
    await repo.save({ ...row, taskKind: "contract", phase: "CONTRACT_PURCHASE", contractId: "C-1", marketWaypoint: "X1-MARKET", destinationWaypoint: "X1-MARKET" });
    const [e] = evaluationsOf(await evaluate(app(), "SHIP-1"));
    expect(e.options.map((o) => o.kind)).not.toContain("contract");
    expect(e.current).toMatchObject({ kind: "contract", target: "C-1" });
    expect(e.current?.creditsPerHour).toBeGreaterThan(0);

    // The same contract, accepted and on offer, scores the same as an option for another ship.
    await new ContractRepo(pool, clock).release("C-1", 0);
    const [other] = evaluationsOf(await evaluate(app(), "SHIP-3"));
    expect(other.options.find((o) => o.kind === "contract")?.creditsPerHour).toBe(e.current?.creditsPerHour);
  });

  it("current: a contract task whose row is gone, and a market the ship scouts that is not in the system, are null, not an error", async () => {
    const repo = new ShipTaskRepo(pool, clock);
    const row = await repo.getOrCreate("SHIP-1");
    await repo.save({ ...row, taskKind: "contract", phase: "CONTRACT_PURCHASE", contractId: "GONE" });
    expect(evaluationsOf(await evaluate(app(), "SHIP-1"))[0].current).toEqual({ kind: "contract", target: "GONE", creditsPerHour: null });
    await repo.save({ ...row, taskKind: "scout", phase: "SCOUT_TRAVEL", asteroidWaypoint: "X1-NOWHERE", contractId: null });
    expect(evaluationsOf(await evaluate(app(), "SHIP-1"))[0].current).toEqual({ kind: "scout", target: "X1-NOWHERE", creditsPerHour: null });
  });

  it("the answer never carries credits, knobs, candidates or positions", async () => {
    await new ContractRepo(pool, clock).record(contract());
    const res = await evaluate(app(), "SHIP-1");
    const text = JSON.stringify(res.body);
    for (const leak of ["credits\"", "knobs", "candidates", "\"x\"", "\"y\"", "1000000", "model", "currentCredits"]) expect(text).not.toContain(leak);
    expect(Object.keys(evaluationsOf(res)[0]).sort()).toEqual(["current", "offOptions", "options", "pinnedKind", "proposal", "shipSymbol", "stamp", "status", "unable"]);
  });

  // meta#484: what a press can confirm. The proposal is the planner's own choice; offOptions is what a weight of 0 hides.
  describe("proposal", () => {
    const first = async (a: Express = app()) => evaluationsOf(await evaluate(a, "SHIP-1"))[0];

    it("is the planner's choice for an idle ship, the pin included, which may not be the best option", async () => {
      await new ContractRepo(pool, clock).record(contract());
      const a = app();
      expect((await first(a)).proposal).toEqual({ kind: "contract", target: "C-1" });

      await new ShipTaskRepo(pool, clock).getOrCreate("SHIP-1");
      await new ShipTaskRepo(pool, clock).setPin("SHIP-1", "scout");
      const pinned = await first(a);
      expect(pinned.options[0].kind).toBe("contract");
      expect(pinned.proposal).toEqual({ kind: "scout", target: pinned.options.find((o) => o.kind === "scout")?.target });
    });

    it("names the kind as a task does (mining), and is null when the planner would assign nothing", async () => {
      await pool.query("UPDATE knob SET value = 0 WHERE name = 'scout.creditsPerRefresh'");
      const a = app();
      expect((await first(a)).proposal).toEqual({ kind: "mining", target: "X1-BELT" });
      await new ShipTaskRepo(pool, clock).getOrCreate("SHIP-1");
      await new ShipTaskRepo(pool, clock).setPin("SHIP-1", "scout");
      expect((await first(a)).proposal).toBeNull();
    });

    it("is the task itself for a ship whose task nothing drives (interrupted)", async () => {
      const repo = new ShipTaskRepo(pool, clock);
      const row = await repo.getOrCreate("SHIP-1");
      await repo.save({ ...row, taskKind: "mining", phase: "SURVEY", asteroidWaypoint: "X1-BELT" });
      expect((await first()).proposal).toEqual({ kind: "mining", target: "X1-BELT" });
    });
  });

  describe("offOptions", () => {
    const first = async () => evaluationsOf(await evaluate(app(), "SHIP-1"))[0];
    const setKnob = (name: string, value: number) => pool.query("UPDATE knob SET value = $2 WHERE name = $1", [name, value]);

    it("is empty while both weights are above 0", async () => {
      await new ContractRepo(pool, clock).record(contract());
      expect((await first()).offOptions).toEqual([]);
    });

    it("lists the kinds at weight 0, scored as at weight 1, best first, and leaves them out of options and proposal", async () => {
      await new ContractRepo(pool, clock).record(contract());
      await setKnob("mine.taskWeight", 1);
      await setKnob("contract.taskWeight", 1);
      const on = (await first()).options;
      const scoreOf = (kind: string) => on.find((o) => o.kind === kind)?.creditsPerHour;
      await setKnob("mine.taskWeight", 0);
      await setKnob("contract.taskWeight", 0);

      const off = await first();

      expect(off.offOptions).toEqual([
        { kind: "contract", target: "C-1", creditsPerHour: scoreOf("contract") },
        { kind: "mining", target: "X1-BELT", creditsPerHour: scoreOf("mining") },
      ]);
      expect(off.options.map((o) => o.kind)).toEqual(["scout"]);
      expect(off.proposal?.kind).toBe("scout");
    });

    it("applies every other rule: the reserve floor, the profit threshold and its hand-accept ruling, and the ship's capability", async () => {
      const repo = new ContractRepo(pool, clock);
      await repo.record(contract({ totalPayment: 100, expectedProfit: -5 }));
      await setKnob("contract.taskWeight", 0);
      await setKnob("mine.taskWeight", 0);
      await setKnob("credit.reserveFloor", 0);
      expect((await first()).offOptions.map((o) => o.kind)).toEqual(["mining"]); // the contract loses money and only its floor would let it in

      await pool.query("UPDATE contract SET operator_accepted = TRUE");
      expect((await first()).offOptions.map((o) => o.target).sort()).toEqual(["C-1", "X1-BELT"]);

      copyShips = [{ ...copyShip("SHIP-1"), mounts: [] }];
      expect((await first()).offOptions.map((o) => o.kind)).toEqual(["contract"]);

      await pool.query("UPDATE contract SET total_payment = 100000000");
      expect((await first()).offOptions).toEqual([]); // spends more than the agent has
    });
  });

  describe("a contract that can no longer be delivered (meta#484)", () => {
    const CASES: [string, unknown[]][] = [
      ["missing from the stored copy", []],
      ["fulfilled", [gameContract("C-1", { fulfilled: true })]],
      ["past its deadline", [gameContract("C-1", { deadline: "2025-12-31T00:00:00Z" })]],
    ];

    it.each(CASES)("%s: left out of proposal and options, so the next best work is proposed", async (_name, stored) => {
      await new ContractRepo(pool, clock).record(contract());
      gameContracts = stored;
      const [e] = evaluationsOf(await evaluate(app(), "SHIP-1"));
      expect(e.options.map((o) => o.kind)).not.toContain("contract");
      expect(e.proposal?.target).toBe(e.options[0].target);
    });

    it.each(CASES)("%s: left out of offOptions", async (_name, stored) => {
      await new ContractRepo(pool, clock).record(contract());
      await pool.query("UPDATE knob SET value = 0 WHERE name = 'contract.taskWeight'");
      gameContracts = stored;
      expect(evaluationsOf(await evaluate(app(), "SHIP-1"))[0].offOptions).toEqual([]);
    });

    it("filters nothing when the stored contracts cannot be read", async () => {
      jest.spyOn(console, "error").mockImplementation(() => undefined);
      await new ContractRepo(pool, clock).record(contract());
      contractsStatus = 500;
      const res = await evaluate(app(), "SHIP-1");
      jest.restoreAllMocks();
      expect(res.status).toBe(200);
      expect(evaluationsOf(res)[0].proposal).toEqual({ kind: "contract", target: "C-1" });
    });

    it("reads no contracts when none is accepted", async () => {
      await new ContractRepo(pool, clock).record(contract({ status: "assigned" }));
      await evaluate(app(), "SHIP-1");
      expect(calls()).not.toContain(CONTRACTS_CALL);
    });
  });

  describe("input", () => {
    it.each([[""], [","], ["SHIP-1,"], ["ship-1"], ["SHIP 1"], ["SHIP-1,,SHIP-2"], ["-A"], ["A".repeat(65)]])("refuses %p with 400 before any read", async (ships) => {
      const res = await evaluate(app(), ships);
      expect(res.status).toBe(400);
      expect(upstream.calls).toEqual([]);
    });

    it("refuses a missing list and a repeated parameter with 400 before any read", async () => {
      const a = app();
      expect((await request(a).get(URL_EVAL).set("Authorization", bearer())).status).toBe(400);
      expect((await request(a).get(`${URL_EVAL}?ships=SHIP-1&ships=SHIP-2`).set("Authorization", bearer())).status).toBe(400);
      expect(upstream.calls).toEqual([]);
    });

    it("refuses 101 distinct ships, takes 100, and counts duplicates once", async () => {
      const a = app();
      const symbols = (n: number) => Array.from({ length: n }, (_, i) => `S-${String(i)}`);
      expect((await evaluate(a, symbols(101).join(","))).status).toBe(400);
      expect(upstream.calls).toEqual([]);
      const ok = await evaluate(a, [...symbols(100), ...symbols(100)].join(","));
      expect(ok.status).toBe(200);
      expect(evaluationsOf(ok)).toHaveLength(100);
    });

    it("answers a repeated ship once, in its first place", async () => {
      const res = await evaluate(app(), "SHIP-2,SHIP-1,SHIP-2");
      expect(evaluationsOf(res).map((e) => e.shipSymbol)).toEqual(["SHIP-2", "SHIP-1"]);
    });
  });

  describe("auth", () => {
    // meta#199: Evaluate is a public read. It reads stores with this service's own machine token, never the caller's
    // header, so a visitor causes exactly the calls an operator does and gets the same body.
    it("is public: no token, a bad token, any scope or kind answer 200 with the operator's body", async () => {
      const a = app();
      const operator = await evaluate(a, "SHIP-1", bearer());
      expect(operator.status).toBe(200);
      for (const auth of [undefined, "Bearer test-token-inactive", bearerWithoutScope(), machineBearer()]) {
        const req = request(a).get(URL_EVAL).query({ ships: "SHIP-1" });
        const res = auth === undefined ? await req : await req.set("Authorization", auth);
        expect(res.status).toBe(200);
        expect(res.body).toEqual(operator.body);
      }
    });

    it("a visitor causes exactly the calls an operator does: the copy's ships and agent, the systems list, one charted waypoint read, nothing else", async () => {
      const a = app();
      await evaluate(a, "SHIP-1", bearer());
      const operatorCalls = calls().sort();
      upstream.calls.length = 0;

      expect((await request(a).get(URL_EVAL).query({ ships: "SHIP-1" })).status).toBe(200);

      expect(calls().sort()).toEqual(operatorCalls);
      expect(calls().sort()).toEqual(PINNED_CALLS);
      expect(calls().some((c) => c.startsWith("POST"))).toBe(false);
    });
  });

  describe("when a store does not answer", () => {
    beforeEach(() => {
      jest.spyOn(console, "error").mockImplementation(() => undefined); // the full upstream text goes to the container log
    });
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it("relays the copy's 503 (no copy yet) as a 503, in the service's envelope, without the upstream's text", async () => {
      copyStatus = 503;
      const res = await evaluate(app(), "SHIP-1");
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ error: { message: "the stored copy does not exist yet; try again shortly" } });
    });

    it("answers a 503 from navigation-service as a 502: only the copy's own 503 means no copy yet", async () => {
      navStatus = 503;
      const res = await evaluate(app(), "SHIP-1");
      expect(res.status).toBe(502);
      expect(res.body).toEqual({ error: { message: "a store the evaluation reads did not answer" } });
    });

    it("answers any other failed read as a 502 without the upstream's text", async () => {
      copyStatus = 500;
      const res = await evaluate(app(), "SHIP-1");
      expect(res.status).toBe(502);
      expect(JSON.stringify(res.body)).not.toContain("no copy yet");
      expect(res.body).toEqual({ error: { message: "a store the evaluation reads did not answer" } });
    });
  });
});
