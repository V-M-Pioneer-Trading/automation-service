import { contractRoutine } from "../contractRoutine";
import { miningRoutine } from "../miningRoutine";
import { loadRoutine } from "../routine";
import type { TaskKind } from "../shipTaskRepo";

/** The assigned market is the scout's target (meta#448): in another kind's routine it names another kind's column. */
describe("loading a routine that names the assigned market", () => {
  it.each([
    ["mining", miningRoutine, "TRAVEL_TO_ASTEROID"],
    ["contract", contractRoutine, "CONTRACT_TRAVEL_TO_MARKET"],
  ])("refuses a %s routine", (kind, routine, step) => {
    const document = {
      do: routine.do.map((entry) => (step in entry ? { [step]: { call: "goTo", with: { place: "assignedMarket" } } } : entry)),
    };

    expect(() => loadRoutine(kind as TaskKind, document)).toThrow(
      `routine ${kind}: ${step}: place assignedMarket is only for a scout routine`
    );
  });
});
