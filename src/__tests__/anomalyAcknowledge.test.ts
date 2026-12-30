import type { Express } from "express";
import http from "http";
import type { AddressInfo } from "net";
import type { Pool } from "pg";
import request from "supertest";
import { AnomalyRepo } from "../anomaly";
import { AnomalyAcknowledgements } from "../anomalyAcknowledgement";
import { ObservationRepo } from "../observations";
import { RETENTION_DAYS, RetentionScheduler } from "../retentionScheduler";
import { createPool, migrate } from "../db";
import { EventLog } from "../eventLog";
import { forceAnomalyTick, stopBackgroundSchedulers } from "../testSupport/appHooks";
import { bearer, MACHINE_TOKEN, TEST_ACTOR } from "../testSupport/authTokens";
import { createTestApp } from "../testSupport/createTestApp";
import { databaseUrl } from "../testSupport/databaseUrl";
import { FakeClock } from "../testSupport/fakeClock";
import { resetDatabase } from "../testSupport/resetDatabase";

const V1 = "/api/automation/v1";
const START = new Date("2026-01-01T00:00:00Z");
const MINUTE = 60_000;
const KEY = "copy_difference:ship:MINING-1:cargo,nav/status";

interface Mark {
  actor: string | null;
  at: string;
}
interface Listed {
  dedupeKey: string;
  detectedAt: string;
  acknowledgement: Mark | null;
}

describe("acknowledging a problem of the anomaly digest (meta#513)", () => {
  let pool: Pool;
  let clock: FakeClock;
  let apps: Express[] = [];

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDatabase(pool);
    clock = new FakeClock(new Date(START));
  });
  afterEach(async () => {
    await Promise.all(apps.map((a) => stopBackgroundSchedulers(a)));
    apps = [];
  });

  const app = (webhookUrl: string | null = null): Express => {
    const made = createTestApp(pool, clock, undefined, { webhookUrl, intervalMs: 3_600_000 });
    apps.push(made);
    return made;
  };
  const at = (minutes: number): void => {
    clock.advance(START.getTime() + minutes * MINUTE - clock.now().getTime());
  };
  const fire = async (dedupeKey = KEY): Promise<void> => {
    await new AnomalyRepo(pool, clock).record({ type: "copy_difference", dedupeKey, detail: {} });
  };
  const acknowledge = (a: Express, dedupeKey: unknown = KEY) =>
    request(a).post(`${V1}/anomalies/acknowledge`).set("Authorization", bearer()).send({ dedupeKey });
  const withdraw = (a: Express, dedupeKey: unknown = KEY) =>
    request(a).post(`${V1}/anomalies/unacknowledge`).set("Authorization", bearer()).send({ dedupeKey });
  /** The whole week, oldest first: the marks of each firing. */
  const marks = async (a: Express, dedupeKey = KEY): Promise<(Mark | null)[]> => {
    const res = await request(a).get(`${V1}/anomalies/digest?windowMinutes=10080`);
    expect(res.status).toBe(200);
    return (res.body as { anomalies: Listed[] }).anomalies
      .filter((x) => x.dedupeKey === dedupeKey)
      .reverse()
      .map((x) => x.acknowledgement);
  };
  const logged = async (): Promise<[string, Record<string, unknown>][]> =>
    (await new EventLog(pool, clock).list()).reverse().map((e) => [e.type, e.detail]);
  const mark = (minutes: number): Mark => ({ actor: TEST_ACTOR, at: new Date(START.getTime() + minutes * MINUTE).toISOString() });

  it("marks every anomaly of the problem with actor and time, and no other", async () => {
    const a = app();
    await fire();
    await fire("error_rate");
    at(15);
    await fire();
    at(20);

    const res = await acknowledge(a);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ dedupeKey: KEY, acknowledgement: mark(20) });
    expect(await marks(a)).toEqual([mark(20), mark(20)]);
    expect(await marks(a, "error_rate")).toEqual([null]);
    expect(await logged()).toEqual([["anomaly_acknowledged", { dedupeKey: KEY, actor: TEST_ACTOR }]]);
  });

  it("holds while the problem goes on: a firing exactly at the window's end, unread, is still the same problem", async () => {
    const a = app();
    await fire();
    await acknowledge(a);
    at(60);
    await fire();
    at(120);
    await fire();

    expect(await marks(a)).toEqual([mark(0), mark(0), mark(0)]);
  });

  it("does not hold once it had stopped: one millisecond past the window is a new problem, even if nobody read in between", async () => {
    const a = app();
    await fire();
    await acknowledge(a);
    at(60 + 1 / MINUTE);
    await fire();
    at(90);
    await fire();

    expect(await marks(a)).toEqual([mark(0), null, null]);

    at(95);
    expect((await acknowledge(a)).body).toEqual({ dedupeKey: KEY, acknowledgement: mark(95) });
    expect(await marks(a)).toEqual([null, mark(95), mark(95)]);
    expect((await logged()).map(([type]) => type)).toEqual(["anomaly_acknowledged", "anomaly_acknowledged"]);
  });

  it("survives a restart", async () => {
    await fire();
    await acknowledge(app());
    await Promise.all(apps.map((x) => stopBackgroundSchedulers(x)));
    at(45);
    const restarted = app();
    await fire();

    expect(await marks(restarted)).toEqual([mark(0), mark(0)]);
  });

  it("shows the problem as open again after it was taken back, and logs who did", async () => {
    const a = app();
    await fire();
    await acknowledge(a);

    const res = await withdraw(a);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ dedupeKey: KEY, acknowledgement: null });
    expect(await marks(a)).toEqual([null]);
    expect((await logged())[1]).toEqual(["anomaly_acknowledgement_withdrawn", { dedupeKey: KEY, actor: TEST_ACTOR }]);
  });

  it("keeps the first mark on a second call, and takes back nothing without one", async () => {
    const a = app();
    await fire();
    expect((await withdraw(a)).status).toBe(200);
    expect((await withdraw(a, "never:fired")).status).toBe(200);
    await acknowledge(a);
    at(5);

    expect((await acknowledge(a)).body).toEqual({ dedupeKey: KEY, acknowledgement: mark(0) });
    expect((await logged()).map(([type]) => type)).toEqual(["anomaly_acknowledged"]);
  });

  it("logs one event for calls made at once", async () => {
    const a = app();
    await fire();

    const acks = await Promise.all([acknowledge(a), acknowledge(a), acknowledge(a)]);
    const takes = await Promise.all([withdraw(a), withdraw(a), withdraw(a)]);

    expect([...acks, ...takes].map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
    expect((await logged()).map(([type]) => type)).toEqual(["anomaly_acknowledged", "anomaly_acknowledgement_withdrawn"]);
  });

  it("refuses a key the digest does not list: never fired, or last fired longer ago than its window", async () => {
    const a = app();
    const refusal = { error: { message: "the digest lists no problem with this dedupeKey" } };
    const never = await acknowledge(a);
    expect([never.status, never.body]).toEqual([404, refusal]);

    await fire();
    at(60 + 1 / MINUTE);
    const stopped = await acknowledge(a);
    expect([stopped.status, stopped.body]).toEqual([404, refusal]);
    expect(await logged()).toEqual([]);

    at(60);
    expect((await acknowledge(a)).status).toBe(200);
  });

  it("refuses a dedupeKey that is no string of 1 to 1000 characters", async () => {
    const a = app();
    for (const bad of [undefined, 7, "", "x".repeat(1001), "a\u0000b", ["error_rate"]]) {
      for (const call of [acknowledge(a, bad ?? null), withdraw(a, bad ?? null)]) {
        const res = await call;
        expect([res.status, res.body]).toEqual([400, { error: { message: "dedupeKey must be a string of 1 to 1000 characters" } }]);
      }
    }
    await fire("x".repeat(1000));
    expect((await acknowledge(a, "x".repeat(1000))).status).toBe(200);
  });

  it("takes the actor from the verified token, never from the body", async () => {
    const a = app();
    await fire();
    const post = (path: string) =>
      request(a).post(`${V1}/anomalies/${path}`).set("Authorization", bearer()).send({ dedupeKey: KEY, actor: "user_forged" });

    expect((await post("acknowledge")).body).toEqual({ dedupeKey: KEY, acknowledgement: mark(0) });
    expect(await marks(a)).toEqual([mark(0)]);
    await post("unacknowledge");

    expect((await logged()).map(([, detail]) => detail.actor)).toEqual([TEST_ACTOR, TEST_ACTOR]);
  });

  it("needs fleet:control", async () => {
    const a = app();
    await fire();
    for (const path of ["acknowledge", "unacknowledge"]) {
      expect((await request(a).post(`${V1}/anomalies/${path}`).send({ dedupeKey: KEY })).status).toBe(401);
      const machine = await request(a)
        .post(`${V1}/anomalies/${path}`)
        .set("Authorization", `Bearer ${MACHINE_TOKEN}`)
        .send({ dedupeKey: KEY });
      expect(machine.status).toBe(403);
    }
    expect(await marks(a)).toEqual([null]);
  });

  it("delivers the same webhook body with and without an acknowledgement", async () => {
    const bodies: string[] = [];
    const hook = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += String(c)));
      req.on("end", () => {
        bodies.push(body);
        res.writeHead(200);
        res.end();
      });
    });
    await new Promise<void>((r) => hook.listen(0, r));
    try {
      const a = app(`http://127.0.0.1:${String((hook.address() as AddressInfo).port)}`);
      // What a restart that refused to resume live leaves behind: recorded, not yet delivered.
      await fire();
      await forceAnomalyTick(a);
      await acknowledge(a);
      at(20);
      await fire();
      await forceAnomalyTick(a);

      const sent = bodies.map((b) => JSON.parse(b) as { dedupeKey: string }).filter((b) => b.dedupeKey === KEY);
      expect(sent.map((b) => Object.keys(b))).toEqual([
        ["id", "type", "dedupeKey", "detectedAt", "detail"],
        ["id", "type", "dedupeKey", "detectedAt", "detail"],
      ]);
    } finally {
      await new Promise<void>((r) => hook.close(() => { r(); }));
    }
  });
});

describe("forgetting old acknowledgements (meta#513)", () => {
  it("drops the row of a key that has not fired for the retention period, and keeps one that still fires", async () => {
    const pool = createPool(databaseUrl());
    try {
      await migrate(pool);
      await resetDatabase(pool);
      const clock = new FakeClock(new Date(START));
      const repo = new AnomalyRepo(pool, clock);
      const acknowledgements = new AnomalyAcknowledgements(pool, clock);
      for (const dedupeKey of ["long:over", "still:firing"]) {
        await repo.record({ type: "error_rate", dedupeKey, detail: {} });
        await acknowledgements.acknowledge(dedupeKey, TEST_ACTOR);
      }
      clock.advance((RETENTION_DAYS + 1) * 24 * 60 * MINUTE);
      await repo.record({ type: "error_rate", dedupeKey: "still:firing", detail: {} });

      await new RetentionScheduler({
        events: new EventLog(pool, clock),
        observations: new ObservationRepo(pool, clock),
        acknowledgements,
        clock,
        intervalMs: MINUTE,
      }).forceTick();

      const { rows } = await pool.query<{ dedupe_key: string }>("SELECT dedupe_key FROM anomaly_acknowledgement");
      expect(rows).toEqual([{ dedupe_key: "still:firing" }]);
    } finally {
      await pool.end();
    }
  });
});
