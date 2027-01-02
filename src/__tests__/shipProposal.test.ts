import request from "supertest";
import type { Express } from "express";
import type { Pool } from "pg";
import { ContractRepo, type ContractRecord } from "../contractRepo";
import { ObservationRepo } from "../observations";
import { createPool, migrate } from "../db";
import { ShipTaskRepo } from "../shipTaskRepo";
import { EARNS } from "../planner";
import { createApp } from "../server";
import { createExpressAuth } from "@v-m-pioneer-trading/clerk-client";
import { inProcessIntrospector, MACHINE_TOKEN } from "../testSupport/authTokens";
import { FakeClock } from "../testSupport/fakeClock";
import { databaseUrl } from "../testSupport/databaseUrl";
import { resetDatabase } from "../testSupport/resetDatabase";
import { startStub, type Recorded, type Stub } from "../testSupport/stubServers";

// meta#518: the one ship worth buying, read from stores only.
const NOW = new Date("2026-01-01T00:00:00Z");
const URL_READ = "/api/automation/v1/autopilot/ship-proposal";
const YARD_READ_AT = "2025-12-31T22:00:00Z";
const NEXT_RESET = "2026-01-08T00:00:00Z";

const waypoint = (symbol: string, type: string, x: number, traits: string[] = []) => ({
  symbol,
  type,
  x,
  y: 0,
  traits: traits.map((t) => ({ symbol: t })),
});

const ship = (symbol: string, overrides: { mounts?: string[]; hold?: number; speed?: number; at?: string; system?: string } = {}) => ({
  symbol,
  nav: { systemSymbol: overrides.system ?? "X1", waypointSymbol: overrides.at ?? "X1-HOME", status: "DOCKED", route: { arrival: NOW.toISOString() } },
  cooldown: { expiration: null },
  fuel: { current: 100, capacity: 100 },
  cargo: { units: 0, capacity: overrides.hold ?? 0, inventory: [] },
  engine: { speed: overrides.speed ?? 9 },
  mounts: (overrides.mounts ?? []).map((m) => ({ symbol: m })),
});

const MINER = ["MOUNT_MINING_LASER_I", "MOUNT_SURVEYOR_I"];

/** A ship on offer, as the game lists it. */
const offer = (type: string, price: number, overrides: { mounts?: string[]; hold?: number; speed?: number } = {}) => ({
  type,
  name: type.toLowerCase(),
  purchasePrice: price,
  frame: { symbol: "FRAME_DRONE", fuelCapacity: 100 },
  engine: { symbol: "ENGINE_IMPULSE_DRIVE_I", speed: overrides.speed ?? 9 },
  modules: [{ symbol: "MODULE_CARGO_HOLD_I", capacity: overrides.hold ?? 15 }, { symbol: "MODULE_MINERAL_PROCESSOR_I" }],
  mounts: (overrides.mounts ?? MINER).map((m) => ({ symbol: m })),
});

interface Proposal {
  shipType: string;
  name: string;
  yard: string;
  price: number;
  priceReadAt: string | null;
  work: { kind: string; target: string; from: string | null; to: string | null; good: string | null; basis: string; paysAtMost: number | null };
  creditsPerHour: number;
  paybackHours: number;
  maxPaybackHours: number;
  credits: number;
  creditsAfter: number;
  reserveFloor: number;
  resetAt: string;
}
interface Answer {
  proposal: Proposal | null;
  reason: string | null;
  nearest: { shipType: string; yard: string; price: number; paybackHours: number } | null;
}

describe("the ship proposal (meta#518)", () => {
  let pool: Pool;
  let upstream: Stub;
  let apps: Express[];
  let clock: FakeClock;
  let ships: unknown[];
  let credits: number;
  let offers: Record<string, unknown[] | undefined>;
  let nextReset: string | undefined;
  let gameContracts: unknown[];
  let readAtHeader: boolean;
  let waypoints: ReturnType<typeof waypoint>[];
  let shipyardStatus: number;
  let contractsStatus: number;

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });
  afterAll(async () => {
    await pool.end();
  });

  const setKnob = (name: string, value: number) => pool.query("UPDATE knob SET value = $2 WHERE name = $1", [name, value]);

  beforeEach(async () => {
    await resetDatabase(pool);
    await setKnob("mine.creditsPerCyclePrior", 1000);
    await setKnob("travel.speedUnitsPerHourPrior", 100);
    await setKnob("cycle.overheadHoursPrior", 1);
    await setKnob("cycle.transactOverheadHoursPrior", 1);
    clock = new FakeClock(NOW);
    ships = [ship("PROBE-1")];
    credits = 100_000;
    nextReset = NEXT_RESET;
    gameContracts = [];
    readAtHeader = true;
    shipyardStatus = 200;
    contractsStatus = 200;
    // The yard and the only market at x=0, the field at x=10: a mining cycle is 20 units and 1.2 h.
    waypoints = [
      waypoint("X1-HOME", "PLANET", 0, ["MARKETPLACE", "SHIPYARD"]),
      waypoint("X1-BELT", "ASTEROID_FIELD", 10),
    ];
    offers = { "X1-HOME": [offer("SHIP_MINING_DRONE", 8000)] };
    apps = [];
    upstream = await startStub((req: Recorded) => {
      if (req.url === "/status") return { status: 200, body: { state: "HEALTHY", resetDate: "2025-12-28", nextPredictedReset: nextReset } };
      if (req.url === "/copy/ships") return { status: 200, body: ships };
      if (req.url === "/copy/agent") return { status: 200, body: { credits } };
      if (req.url === "/copy/contracts") return { status: contractsStatus, body: gameContracts };
      if (req.url === "/systems") return { status: 200, body: { data: [{ symbol: "X1", charted: true }, { symbol: "X9", charted: true }] } };
      if (req.url === "/systems/X1/waypoints") return { status: 200, body: { data: waypoints } };
      if (req.url === "/systems/X1/markets" && req.headers.authorization === undefined) {
        return { status: 200, body: { markets: [{ symbol: "X1-HOME", exchange: [{ symbol: "FUEL" }], tradeGoods: [{ symbol: "IRON_ORE", sellPrice: 10, purchasePrice: 10 }] }] } };
      }
      const yard = /^\/waypoints\/([A-Z0-9-]+)\/shipyard$/.exec(req.url)?.[1];
      // Only a read without a token is stored only.
      if (yard !== undefined && req.headers.authorization === undefined) {
        if (shipyardStatus !== 200) return { status: shipyardStatus, body: "x" };
        const listed = offers[yard];
        if (listed === undefined) return { status: 401, body: {} };
        return {
          status: 200,
          body: { symbol: yard, shipTypes: [], ships: listed },
          ...(readAtHeader ? { headers: { "X-Read-At": YARD_READ_AT } } : {}),
        };
      }
      return { status: 500, body: { error: { message: "no other call is allowed" } } };
    });
  });
  afterEach(async () => {
    for (const a of apps) await (a.locals.stopBackgroundSchedulers as () => Promise<void>)();
    await upstream.close();
  });

  const app = async (): Promise<Express> => {
    const a = createApp({
      pool,
      clock,
      auth: createExpressAuth(inProcessIntrospector),
      authTokenSource: { getToken: () => Promise.resolve(MACHINE_TOKEN) },
      universeReset: { statusUrl: `${upstream.url}/status` },
      mining: {
        agentServiceUrl: upstream.url,
        fleetServiceUrl: upstream.url,
        navigationServiceUrl: upstream.url,
        marketServiceUrl: upstream.url,
        schedulerIntervalMs: 100_000,
        replanIntervalMs: 300_000,
      },
    });
    apps.push(a);
    await (a.locals.firstResetPoll as () => Promise<void>)();
    upstream.calls.length = 0;
    return a;
  };
  const read = async (): Promise<Answer> => {
    const res = await request(await app()).get(URL_READ);
    expect(res.status).toBe(200);
    return res.body as Answer;
  };
  const calls = () => upstream.calls.map((c) => `${c.method} ${c.url}`).sort();

  /** No press yet and not armed (meta#518). */
  const untouched = { stamp: "0", pressable: false, blocked: "disarmed", order: null };

  it("a type that pays back in time is proposed, with its numbers", async () => {
    // 1000 a cycle of 20 units at 100 an hour plus 1 h: 833.33 an hour, 8000 in 9.6 h.
    expect(await read()).toEqual({
      reason: null,
      nearest: null,
      ...untouched,
      proposal: {
        priceLimit: 8800,
        buyer: { state: "at-yard", shipSymbol: "PROBE-1", scout: true, flightHours: 0 },
        shipType: "SHIP_MINING_DRONE",
        name: "ship_mining_drone",
        yard: "X1-HOME",
        price: 8000,
        priceReadAt: "2025-12-31T22:00:00.000Z",
        work: { kind: "mining", target: "X1-BELT", from: "X1-BELT", to: null, good: null, basis: "assumed", paysAtMost: null },
        creditsPerHour: 833.33,
        paybackHours: 9.6,
        maxPaybackHours: 24,
        credits: 100_000,
        creditsAfter: 92_000,
        reserveFloor: 5000,
        resetAt: "2026-01-08T00:00:00.000Z",
      },
    });
  });

  it("is public, costs only stored reads, and writes nothing", async () => {
    const count = async () => (await pool.query("SELECT (SELECT count(*) FROM event_log) + (SELECT count(*) FROM ship_task) AS n")).rows[0] as { n: string };
    const a = await app();
    const before = await count();
    const res = await request(a).get(URL_READ);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    // The system of the fleet's ship, and no other: a yard elsewhere is none we can buy at.
    expect(calls()).toEqual([
      "GET /copy/agent", "GET /copy/ships", "GET /systems", "GET /systems/X1/markets", "GET /systems/X1/waypoints", "GET /waypoints/X1-HOME/shipyard",
    ]);
    expect(await count()).toEqual(before);
  });

  it("without the header the price has no age", async () => {
    readAtHeader = false;
    expect((await read()).proposal?.priceReadAt).toBeNull();
  });

  const none = (reason: string, nearest: Answer["nearest"] = null) => ({ proposal: null, reason, nearest, ...untouched });
  const drone = (paybackHours = 9.6, price = 8000, shipType = "SHIP_MINING_DRONE") => ({ shipType, yard: "X1-HOME", price, paybackHours });
  const probe = offer("SHIP_PROBE", 100, { mounts: [], hold: 0 });

  it("no yard in the fleet's systems: no-yard", async () => {
    waypoints[0] = waypoint("X1-HOME", "PLANET", 0, ["MARKETPLACE"]);
    expect(await read()).toEqual(none("no-yard"));
  });

  it("no stored price at any yard: no-prices", async () => {
    offers = {};
    expect(await read()).toEqual(none("no-prices"));
  });

  it("no predicted reset: reset-unknown", async () => {
    nextReset = undefined;
    expect(await read()).toEqual(none("reset-unknown"));
  });

  it("the payback ends after the next reset: reset-too-near", async () => {
    nextReset = "2026-01-01T09:00:00Z"; // 9 h away, payback 9.6 h
    expect(await read()).toEqual(none("reset-too-near", drone()));
  });

  it("a payback at the knob or over it: payback-too-long", async () => {
    await setKnob("ship.maxPaybackHours", 9);
    expect(await read()).toEqual(none("payback-too-long", drone()));
  });

  it("a purchase that ends exactly on the floor is proposed; one credit less is reserve-floor", async () => {
    credits = 13_000;
    expect((await read()).proposal?.creditsAfter).toBe(5000);
    credits = 12_999;
    expect(await read()).toEqual(none("reserve-floor", drone()));
  });

  it("a type that earns nothing or pays back later never hides the floor", async () => {
    credits = 13_000;
    offers = { "X1-HOME": [probe, offer("SHIP_MINING_DRONE", 20_000)] };
    expect(await read()).toEqual(none("reserve-floor", drone(24, 20_000)));
  });

  it("the reason is the rule the shortest payback fails", async () => {
    await setKnob("ship.maxPaybackHours", 8);
    credits = 13_000;
    offers = { "X1-HOME": [offer("SHIP_DEAR", 9000), offer("SHIP_MINING_DRONE", 8000)] };
    expect(await read()).toEqual(none("payback-too-long", drone()));
  });

  it("a contract whose goods the credits left cannot buy: reserve-floor", async () => {
    await new ContractRepo(pool, clock).record(contract({ totalPayment: 100_000, expectedProfit: 50_000 }));
    offeredByGame();
    offers = hauler;
    credits = 90_000; // 40 000 left, the goods cost 50 000
    expect(await read()).toMatchObject({ proposal: null, reason: "reserve-floor", nearest: { shipType: "SHIP_LIGHT_HAULER" } });
  });

  it("no type can do earning work: no-free-work, and scouting never proposes", async () => {
    await setKnob("scout.creditsPerRefresh", 1_000_000);
    offers = { "X1-HOME": [probe] };
    expect(await read()).toEqual(none("no-free-work"));
  });

  it("a weight of 0 switches a kind off", async () => {
    await setKnob("mine.taskWeight", 0);
    expect(await read()).toEqual(none("no-free-work"));
  });

  it("the task weight steers the choice between kinds, never the credits per hour", async () => {
    await setKnob("mine.taskWeight", 3);
    expect((await read()).proposal?.creditsPerHour).toBe(833.33);
  });

  it("the shortest payback wins, over a higher price and over higher earnings", async () => {
    ships = [ship("MINER-1", { mounts: MINER, hold: 30 })];
    await new ShipTaskRepo(pool, clock).takeManualControl("MINER-1");
    // Hold 30 earns 833.33 an hour, hold 15 half of it.
    offers = { "X1-HOME": [offer("SHIP_SMALL", 8000, { hold: 15 }), offer("SHIP_BIG", 10_000, { hold: 30 })] };
    expect((await read()).proposal?.shipType).toBe("SHIP_BIG");
    offers = { "X1-HOME": [offer("SHIP_SMALL", 3000, { hold: 15 }), offer("SHIP_BIG", 10_000, { hold: 30 })] };
    expect((await read()).proposal?.shipType).toBe("SHIP_SMALL");
  });

  it("speed and hold are measured against the fastest engine and the largest miner's hold", async () => {
    ships = [ship("MINER-1", { mounts: MINER, hold: 30, speed: 9 }), ship("MINER-2", { mounts: MINER, hold: 10, speed: 9 }), ship("FAST-1", { speed: 18 })];
    for (const miner of ["MINER-1", "MINER-2"]) await new ShipTaskRepo(pool, clock).takeManualControl(miner);
    expect((await read()).proposal?.creditsPerHour).toBe(357.14);
  });

  it("a hand-accepted contract gives the new ship no priority over better work", async () => {
    await new ContractRepo(pool, clock).record(contract({ totalPayment: 1000, expectedProfit: -100, operatorAccepted: true }));
    offeredByGame();
    expect((await read()).proposal?.work.kind).toBe("mining");
    await pool.query("UPDATE contract SET expected_profit = 10");
    expect((await read()).proposal?.work.kind).toBe("mining");
  });

  it("a contract at a loss the floor would let through earns nothing", async () => {
    await new ContractRepo(pool, clock).record(contract({ totalPayment: 1000, expectedProfit: -100 }));
    offeredByGame();
    offers = hauler;
    expect(await read()).toEqual(none("no-free-work"));
  });

  it("a half-bought contract that goes on at a loss earns nothing", async () => {
    await new ContractRepo(pool, clock).record(contract({ totalPayment: 100, onFulfilled: 100, expectedProfit: -100 }));
    await pool.query("UPDATE contract SET goods_spent = 500");
    offeredByGame();
    offers = hauler;
    expect(await read()).toEqual(none("no-free-work"));
  });

  it("a contract a ship's task holds is not free", async () => {
    await new ContractRepo(pool, clock).record(contract());
    offeredByGame();
    offers = hauler;
    ships = [ship("HAULER-1", { hold: 40 })];
    const repo = new ShipTaskRepo(pool, clock);
    const task = await repo.getOrCreate("HAULER-1");
    await repo.save({ ...task, taskKind: "contract", contractId: "C-1" });
    // The idle ship would take nothing, so only the task holds it.
    expect(await read()).toEqual(none("no-free-work"));
  });

  it("an idle ship holds the place it would earn at, though it would scout first", async () => {
    await setKnob("scout.creditsPerRefresh", 500);
    ships = [ship("MINER-1", { mounts: MINER, hold: 15 })];
    expect(await read()).toEqual(none("no-free-work"));
    const repo = new ShipTaskRepo(pool, clock);
    await repo.getOrCreate("MINER-1");
    await repo.setPin("MINER-1", "scout");
    expect((await read()).proposal?.work.target).toBe("X1-BELT");
  });

  it("a smaller hold and a slower engine than the fleet's miners lower the result; bigger ones do not raise it", async () => {
    ships = [ship("MINER-1", { mounts: MINER, hold: 30, speed: 18 })];
    await new ShipTaskRepo(pool, clock).takeManualControl("MINER-1");
    // Half the speed and half the hold: 500 a cycle of 20 units at 50 an hour plus 1 h = 357.14.
    expect((await read()).proposal?.creditsPerHour).toBe(357.14);
    offers = { "X1-HOME": [offer("SHIP_MINING_DRONE", 8000, { hold: 60, speed: 36 })] };
    expect((await read()).proposal?.creditsPerHour).toBe(833.33);
  });

  it("a field a ship's task holds does not count", async () => {
    ships = [ship("MINER-1", { mounts: MINER, hold: 15 })];
    const repo = new ShipTaskRepo(pool, clock);
    const task = await repo.getOrCreate("MINER-1");
    await repo.save({ ...task, taskKind: "mining", asteroidWaypoint: "X1-BELT" });
    expect(await read()).toEqual(none("no-free-work"));
  });

  it("nor does the field an idle ship would take now: the next proposal counts a ship just bought", async () => {
    ships = [ship("MINER-1", { mounts: MINER, hold: 15 })];
    expect(await read()).toEqual(none("no-free-work"));
    waypoints.push(waypoint("X1-BELT2", "ASTEROID_FIELD", 20));
    expect((await read()).proposal?.work.target).toBe("X1-BELT2");
  });

  const contract = (overrides: Partial<ContractRecord> = {}): ContractRecord => ({
    contractId: "C-1",
    tradeSymbol: "IRON_ORE",
    destinationWaypoint: "X1-HOME",
    unitsRequired: 15,
    totalPayment: 60_000,
    status: "accepted",
    expectedProfit: 59_000,
    cycleHours: 1,
    travelDistance: 0,
    procurementMarket: "X1-HOME",
    operatorAccepted: false,
    ...overrides,
  });
  const hauler = { "X1-HOME": [offer("SHIP_LIGHT_HAULER", 50_000, { mounts: [], hold: 40 })] };
  const offeredByGame = () => {
    gameContracts = [{ id: "C-1", accepted: true, fulfilled: false, terms: { deadline: "2026-02-01T00:00:00Z", payment: { onAccepted: 0, onFulfilled: 0 }, deliver: [] } }];
  };

  it("one contract that pays once may justify a ship, and says the most it can bring", async () => {
    await new ContractRepo(pool, clock).record(contract());
    offeredByGame();
    offers = hauler;
    expect((await read()).proposal).toMatchObject({
      shipType: "SHIP_LIGHT_HAULER",
      work: { kind: "contract", target: "C-1", from: "X1-HOME", to: "X1-HOME", good: "IRON_ORE", basis: "assumed", paysAtMost: 60_000 },
      creditsPerHour: 59_000,
      paybackHours: 0.85,
    });
  });

  it("a contract says the payment still to come, without the advance", async () => {
    await new ContractRepo(pool, clock).record(contract({ onFulfilled: 45_000 }));
    offeredByGame();
    offers = hauler;
    expect((await read()).proposal?.work.paysAtMost).toBe(45_000);
  });

  it("payback counts no advance that is already paid", async () => {
    // 59 000 profit of which 50 000 arrived on accepting: 9 000 an hour is to come, so 50 000 take 5.56 h, not 0.85 h.
    await new ContractRepo(pool, clock).record(contract({ onFulfilled: 10_000 }));
    offeredByGame();
    offers = hauler;
    await setKnob("ship.maxPaybackHours", 2);
    expect(await read()).toMatchObject({ proposal: null, reason: "payback-too-long", nearest: { paybackHours: 5.56 } });
    await setKnob("ship.maxPaybackHours", 24);
    expect((await read()).proposal).toMatchObject({ creditsPerHour: 9000, paybackHours: 5.56, work: { paysAtMost: 10_000 } });
  });

  // Money no object, the ship would take this contract, which is worth nothing without its advance.
  const advanced = () => contract({ totalPayment: 60_000, onFulfilled: 20_000, expectedProfit: 15_000 });

  it("a contract the credits left cannot carry hides no free mining", async () => {
    await new ContractRepo(pool, clock).record(advanced());
    offeredByGame();
    credits = 50_000; // 42 000 left, the goods cost 45 000
    expect((await read()).proposal).toMatchObject({ shipType: "SHIP_MINING_DRONE", work: { kind: "mining" }, paybackHours: 9.6 });
  });

  it("and affordable, it is what the ship would take: no-free-work, never the floor", async () => {
    await new ContractRepo(pool, clock).record(advanced());
    offeredByGame();
    expect(await read()).toEqual(none("no-free-work"));
  });

  it("nor does it hide the floor on a miner", async () => {
    await new ContractRepo(pool, clock).record(advanced());
    offeredByGame();
    credits = 12_999;
    expect(await read()).toEqual(none("reserve-floor", drone()));
  });

  // The drone at 8 000 over a floor of 5 000. "worthless": nothing to buy, and no more than its advance. "too dear":
  // goods for more than the balance, and again no more than its advance.
  const CONTRACTS = {
    none: null,
    worthless: { totalPayment: 1000, onFulfilled: 0, expectedProfit: 1000 },
    "too dear": { totalPayment: 3_000_000, onFulfilled: 1_000_000, expectedProfit: 1_000_000 },
  } as const;
  it.each([
    // credits, field, contract, answer
    [12_999, "free", "none", "reserve-floor"],
    [12_999, "free", "worthless", "reserve-floor"],
    [12_999, "free", "too dear", "reserve-floor"],
    [12_999, "held", "none", "no-free-work"],
    [12_999, "held", "worthless", "no-free-work"],
    [12_999, "held", "too dear", "no-free-work"],
    [13_000, "free", "none", "proposed"],
    [13_000, "free", "worthless", "no-free-work"],
    [13_000, "free", "too dear", "proposed"],
    [13_000, "held", "none", "no-free-work"],
    [13_000, "held", "worthless", "no-free-work"],
    [13_000, "held", "too dear", "no-free-work"],
    [1_000_000, "free", "none", "proposed"],
    [1_000_000, "free", "worthless", "no-free-work"],
    [1_000_000, "free", "too dear", "proposed"],
    [1_000_000, "held", "none", "no-free-work"],
    [1_000_000, "held", "worthless", "no-free-work"],
    [1_000_000, "held", "too dear", "no-free-work"],
  ] as const)("credits %i, field %s, contract %s: %s", async (balance, field, offered, expected) => {
    credits = balance;
    const terms = CONTRACTS[offered];
    if (terms !== null) {
      await new ContractRepo(pool, clock).record(contract(terms));
      offeredByGame();
    }
    if (field === "held") {
      ships = [ship("MINER-1", { mounts: MINER, hold: 15 })];
      const repo = new ShipTaskRepo(pool, clock);
      const task = await repo.getOrCreate("MINER-1");
      await repo.save({ ...task, taskKind: "mining", asteroidWaypoint: "X1-BELT" });
    }
    const answer = await read();
    expect(answer.proposal === null ? answer.reason : "proposed").toBe(expected);
  });

  it("a payback of exactly the knob is refused", async () => {
    await setKnob("cycle.overheadHoursPrior", 0.8); // 1 h a cycle: 1000 an hour, 8 h
    await setKnob("ship.maxPaybackHours", 8);
    expect(await read()).toEqual(none("payback-too-long", drone(8)));
  });

  it("the contract weight is not counted as credits", async () => {
    await new ContractRepo(pool, clock).record(contract());
    offeredByGame();
    offers = hauler;
    await setKnob("contract.taskWeight", 3);
    expect((await read()).proposal?.creditsPerHour).toBe(59_000);
  });

  it("a measured field is measured, and lowered for a smaller hold", async () => {
    ships = [ship("MINER-1", { mounts: MINER, hold: 30 })];
    await new ShipTaskRepo(pool, clock).takeManualControl("MINER-1");
    const observations = new ObservationRepo(pool, clock);
    await observations.recordTravel({ distance: 100, hours: 1 });
    await observations.recordMiningCycle({ shipSymbol: "MINER-1", asteroidWaypoint: "X1-BELT", revenue: 3000, cycleHours: 1.2, travelDistance: 20, unitsExtracted: 30 });
    // Half the hold: 1500 a cycle of 1.2 h.
    expect((await read()).proposal).toMatchObject({ creditsPerHour: 1250, work: { basis: "measured" } });
  });

  it("a contract at a loss earns nothing, hand-accepted or not", async () => {
    await new ContractRepo(pool, clock).record(contract({ expectedProfit: -100, operatorAccepted: true }));
    offeredByGame();
    offers = hauler;
    expect(await read()).toEqual(none("no-free-work"));
  });

  it("a contract an idle ship would take is not free", async () => {
    await new ContractRepo(pool, clock).record(contract());
    offeredByGame();
    offers = hauler;
    ships = [ship("HAULER-1", { hold: 40 })];
    expect(await read()).toEqual(none("no-free-work"));
  });

  it("every kind of task has its word on what a new ship could earn with it", () => {
    const kinds = Object.fromEntries(Object.entries(EARNS).map(([kind, entry]) => [kind, typeof entry === "function" ? "proposes" : entry]));
    expect(kinds).toEqual({
      mining: "proposes",
      contract: "proposes",
      scout: "earns-nothing",
      construction: "earns-nothing",
      siphon: "not-started",
      trade: "not-started",
    });
  });

  it("an unreadable store proposes nothing and says so", async () => {
    shipyardStatus = 500;
    expect(await read()).toEqual(none("stores-unreadable"));
    shipyardStatus = 200;
    await new ContractRepo(pool, clock).record(contract());
    contractsStatus = 500;
    expect(await read()).toEqual(none("stores-unreadable"));
  });

  it("reads at the same time wait their turn and share an answer", async () => {
    const a = await app();
    const server = [request(a).get(URL_READ), request(a).get(URL_READ), request(a).get(URL_READ)];
    const all = await Promise.all(server);
    expect(all.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(calls().filter((c) => c === "GET /copy/ships").length).toBeLessThanOrEqual(2);
  });
});
