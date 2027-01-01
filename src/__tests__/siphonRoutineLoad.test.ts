import { siphonRoutine } from "../builtInRoutines";
import { miningRoutine } from "../miningRoutine";
import { loadRoutine, type Routine } from "../routine";

/** What the words refuse at load for the siphon kind (meta#515). No database. */

const withAction = (routine: Routine, task: string, call: string) => ({
  do: routine.do.map((entry) => (task in entry ? { [task]: { call } } : entry)),
});

describe("loading a siphon routine", () => {
  it("takes the built-in one", () => {
    expect(() => loadRoutine("siphon", siphonRoutine)).not.toThrow();
  });

  it("refuses a survey, which gas does not need", () => {
    expect(() => loadRoutine("siphon", withAction(siphonRoutine, "SIPHON_EXTRACT", "survey"))).toThrow("action survey is only for a mining routine");
  });

  it("refuses the siphon word in a mining routine", () => {
    expect(() => loadRoutine("mining", withAction(miningRoutine, "SURVEY", "siphon"))).toThrow("action siphon is only for a siphon routine");
  });
});
