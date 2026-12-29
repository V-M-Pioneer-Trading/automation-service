import type { Pool } from "pg";
import { createPool, migrate } from "../db";
import { formatReport, loadDecisions, parseDuration, parseOverrides, replayDecision } from "../replay";
import { resetDatabase } from "../testSupport/resetDatabase";
import { databaseUrl } from "../testSupport/databaseUrl";

/**
 * Replay is what makes "every decision is replayable" a fact rather than a
 * claim about the log's shape. These cases check that a logged decision really
 * can be re-scored under different knobs without touching the game.
 */
describe("replay argument parsing", () => {
  it("accepts a real knob within its bounds", () => {
    expect(parseOverrides(["mine.taskWeight=2"])).toEqual({ "mine.taskWeight": 2 });
  });

  it("rejects an unknown knob rather than silently ignoring it", () => {
    expect(() => parseOverrides(["mine.notAKnob=2"])).toThrow(/unknown knob/);
  });

  it("rejects a value the API itself would reject", () => {
    expect(() => parseOverrides(["mine.taskWeight=999"])).toThrow(/between 0 and 10/);
  });

  it("reads durations the way an operator would write them", () => {
    expect(parseDuration("90m")).toBe(90 * 60_000);
    expect(parseDuration("2h")).toBe(2 * 3_600_000);
    expect(parseDuration("7d")).toBe(7 * 86_400_000);
    expect(parseDuration("3")).toBe(3 * 3_600_000); // bare numbers are hours
    expect(() => parseDuration("soon")).toThrow(/could not read duration/);
  });
});

describe("replayDecision", () => {
  const decision = {
    id: "1",
    occurredAt: "2026-01-01T00:00:00.000Z",
    chosen: "X1-NEAR",
    chosenKind: "mine",
    shipSymbol: "MINING-1",
    systemSymbol: "X1-TEST",
    shipWaypoint: "X1-MARKET",
    currentCredits: 100_000,
    committedCredits: 0,
    knobsUsed: { "mine.taskWeight": 1, "credit.reserveFloor": 0 },
    model: { speedUnitsPerHour: 30, overheadHours: 0.3, fuelCreditsPerUnitDistance: 5, fleetCreditsPerCycle: 5000 },
    candidates: [
      { waypoint: "X1-NEAR", reachable: true, distance: 10, creditsPerCycle: 5000 },
      { waypoint: "X1-FAR", reachable: true, distance: 40, creditsPerCycle: 9000 },
      { waypoint: "X1-UNREACHABLE", reachable: false },
    ],
  };

  it("reproduces the original choice when nothing is overridden", () => {
    const outcome = replayDecision(decision, {});
    expect(outcome.replayedChoice).toBe("X1-NEAR");
    expect(outcome.changed).toBe(false);
  });

  it("names a field dropped for having no way out, and still reproduces the choice (meta#456)", () => {
    const dropped = { waypoint: "X1-TRAP", reachable: false, reason: "no-way-out" as const };
    const outcome = replayDecision({ ...decision, candidates: [...decision.candidates, dropped] }, {});
    expect(outcome.changed).toBe(false);
    expect(outcome.replayedCandidates.find((c) => c.waypoint === "X1-TRAP")?.excluded).toBe("no-way-out");
  });

  it("shows a reserve floor excluding the choice that was actually made", () => {
    // The near field's round trip costs 10 * 2 * 5 = 100 credits. A floor just
    // under the balance rules it out, and the far field with it.
    const outcome = replayDecision(decision, { "credit.reserveFloor": 99_950 });
    expect(outcome.replayedChoice).toBeNull();
    expect(outcome.changed).toBe(true);
    expect(outcome.replayedCandidates.find((c) => c.waypoint === "X1-NEAR")?.excluded).toBe("reserve-floor");
  });

  it("judges the floor on the balance minus what assigned contracts had yet to buy, as the planner did (meta#198)", () => {
    // The floor alone leaves 100 credits for the near field's 100-credit round trip; the committed spend takes them.
    const atFloor = { "credit.reserveFloor": 99_900 };
    expect(replayDecision(decision, atFloor).replayedChoice).toBe("X1-NEAR");
    const committed = replayDecision({ ...decision, committedCredits: 1 }, atFloor);
    expect(committed.replayedChoice).toBeNull();
    expect(committed.replayedCandidates.find((c) => c.waypoint === "X1-NEAR")?.excluded).toBe("reserve-floor");
  });

  it("judges a fuel-free ship's floor on the fuel cost the planner recorded, not one re-derived from the distance (meta#198)", () => {
    // A probe flies without fuel: the planner recorded estimatedFuelCost 0, so a floor at the whole balance still
    // lets the near field through, as it did live. Re-deriving 10 * 2 * 5 = 100 would exclude it.
    const fuelFree = { ...decision, candidates: decision.candidates.map((c) => (c.reachable ? { ...c, estimatedFuelCost: 0 } : c)) };
    expect(replayDecision(fuelFree, { "credit.reserveFloor": 100_000 }).replayedChoice).toBe("X1-NEAR");
    expect(replayDecision(decision, { "credit.reserveFloor": 100_000 }).replayedChoice).toBeNull(); // no recorded cost: the distance, as before
  });

  it("excludes what the planner would have called unviable, not just what the floor rules out", () => {
    // `mine.taskWeight = 0` is an off switch in the planner: a zero score loses
    // to idling and the decision is logged as `planner_no_viable_target`.
    // Replay used to apply only the reserve-floor half of that rule, so it
    // reported a chosen field for every decision the planner had declined to
    // make — a confident wrong answer in the one tool an operator uses to
    // check a knob before turning it.
    const outcome = replayDecision(decision, { "mine.taskWeight": 0 });
    expect(outcome.replayedChoice).toBeNull();
    expect(outcome.replayedCandidates.find((c) => c.waypoint === "X1-NEAR")?.excluded).toBe("not-worth-it");
  });

  it("never scores an unreachable candidate", () => {
    const outcome = replayDecision(decision, {});
    expect(outcome.replayedCandidates.find((c) => c.waypoint === "X1-UNREACHABLE")).toMatchObject({
      score: null,
      excluded: "unreachable",
    });
  });

  it("replays each field's measured revenue, so overrides change policy and not evidence", () => {
    const outcome = replayDecision(decision, { "mine.taskWeight": 5 });
    const near = outcome.replayedCandidates.find((c) => c.waypoint === "X1-NEAR");
    const far = outcome.replayedCandidates.find((c) => c.waypoint === "X1-FAR");
    // Both scale by the same weight — the ranking between them is unchanged,
    // which is the honest answer: a global weight cannot reorder fields.
    const baselineScore = (waypoint: string): number => {
      const score = replayDecision(decision, {}).replayedCandidates.find((c) => c.waypoint === waypoint)?.score;
      if (score === undefined || score === null) throw new Error(`no baseline score for ${waypoint}`);
      return score;
    };
    expect((far?.score ?? 0) / (near?.score ?? 1)).toBeCloseTo(baselineScore("X1-FAR") / baselineScore("X1-NEAR"));
  });

  it("reports plainly when a change would have altered nothing", () => {
    const report = formatReport([replayDecision(decision, { "mine.taskWeight": 2 })], { "mine.taskWeight": 2 }, false);
    expect(report).toContain("0 of 1 decision(s) would have changed");
    expect(report).toContain("would not have altered any past assignment");
  });

  it("does not call an empty run a knob change, since none was made", () => {
    const report = formatReport([replayDecision(decision, {})], {}, false);
    expect(report).toContain("no overrides");
    expect(report).not.toContain("This knob change");
  });

  /**
   * A no-override replay must reproduce history exactly. If it doesn't, the
   * logged inputs and the scoring code have drifted apart and replay can no
   * longer be trusted — that has to be said out loud, not silently reported
   * as an interesting finding.
   */
  it("warns loudly if a decision changes with no overrides applied", () => {
    const drifted = { ...decision, chosen: "X1-FAR" }; // log says FAR; scoring says NEAR
    const report = formatReport([replayDecision(drifted, {})], {}, false);
    expect(report).toContain("Warning:");
    expect(report).toContain("may have drifted");
  });
});

describe("loadDecisions", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createPool(databaseUrl());
    await migrate(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await resetDatabase(pool);
  });

  const insertAssignment = async (type: string, detail: Record<string, unknown>) => {
    await pool.query(`INSERT INTO event_log (occurred_at, type, detail) VALUES ($1, $2, $3)`, [
      new Date(),
      type,
      detail,
    ]);
  };

  it("reads both live and shadow decisions, and skips events with no candidates logged", async () => {
    const detail = {
      chosen: "X1-BELT",
      chosenKind: "mine",
      currentCredits: 50_000,
      knobsUsed: { "mine.taskWeight": 1 },
      model: { speedUnitsPerHour: 30, overheadHours: 0.3, fuelCreditsPerUnitDistance: 5 },
      candidates: [{ waypoint: "X1-BELT", reachable: true, distance: 12, creditsPerCycle: 5000 }],
    };
    await insertAssignment("planner_assignment", detail);
    await insertAssignment("planner_shadow_assignment", detail);
    await insertAssignment("planner_no_viable_target", { shipSymbol: "MINING-1" });

    const decisions = await loadDecisions(pool, new Date(Date.now() - 3_600_000), 100);
    expect(decisions).toHaveLength(2);
    expect(decisions[0].chosen).toBe("X1-BELT");
    expect(decisions[0].candidates).toHaveLength(1);
  });

  /** A contract or scout decision nests the mining scoring one level down. */
  it("finds the mining candidates inside a decision that a contract won", async () => {
    await insertAssignment("planner_assignment", {
      chosenKind: "contract",
      contractId: "C-1",
      miningDetail: {
        chosen: "X1-BELT",
        currentCredits: 50_000,
        knobsUsed: { "mine.taskWeight": 1 },
        model: { speedUnitsPerHour: 30, overheadHours: 0.3, fuelCreditsPerUnitDistance: 5 },
        candidates: [{ waypoint: "X1-BELT", reachable: true, distance: 12, creditsPerCycle: 5000 }],
      },
    });

    const decisions = await loadDecisions(pool, new Date(Date.now() - 3_600_000), 100);
    expect(decisions).toHaveLength(1);
    expect(decisions[0].chosenKind).toBe("contract");
    expect(decisions[0].candidates).toHaveLength(1);
  });

  it("says so clearly when there is nothing to replay", () => {
    expect(formatReport([], { "mine.taskWeight": 2 }, false)).toContain("No replayable planner decisions");
  });
});
