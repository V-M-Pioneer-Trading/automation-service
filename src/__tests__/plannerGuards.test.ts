import type { Request } from "express";
import { PlannerController } from "../controllers/planner.controller";
import { PLANNER_LOCAL } from "../controllers/support";

/**
 * Both routes are registered only with a fleet scheduler (server.ts), so a
 * missing collaborator is a wiring error: it must throw, never answer 200.
 */
const withoutScheduler = { app: { locals: { [PLANNER_LOCAL]: { scheduler: null, evaluate: null } } } } as unknown as Request;

describe("planner routes without a fleet scheduler", () => {
  it("replan throws instead of answering requested: true", () => {
    expect(() => new PlannerController().replan(withoutScheduler)).toThrow("replan served without a fleet scheduler");
  });

  it("evaluation throws instead of answering an empty list", async () => {
    await expect(new PlannerController().plannerEvaluation(withoutScheduler, "MINING-1")).rejects.toThrow(
      "evaluation served without a fleet scheduler"
    );
  });

  it("evaluation still answers 400 for a bad ships list first", async () => {
    await expect(new PlannerController().plannerEvaluation(withoutScheduler, "not a ship")).rejects.toMatchObject({ status: 400 });
  });
});
