import { miningRoutine } from "../miningRoutine";
import { loadRoutine, type Routine } from "../routine";
import { siphonRoutine } from "../siphonRoutine";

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

  /** The built-in never reads a market; a routine that does must fly a siphoning ship back by its own phase. */
  it("sends a siphoning ship back to the market it reads by its own flight", async () => {
    const reading = {
      do: siphonRoutine.do.map((entry) =>
        "SIPHON_SELL" in entry ? { SIPHON_SELL: { call: "readMarket", with: { place: "bestMarket" }, then: "end" } } : entry
      ),
    };
    const advance = loadRoutine("siphon", reading);
    const task = { shipSymbol: "GAS-1", phase: "SIPHON_SELL", waitingUntil: null, asteroidWaypoint: "X1-G", marketWaypoint: "X1-M" };
    const ship = { nav: { waypointSymbol: "X1-G", status: "DOCKED" }, fuel: { capacity: 0 } };

    const result = await advance({ task, ship } as unknown as Parameters<typeof advance>[0]);

    expect(result?.task.phase).toBe("SIPHON_TRAVEL_TO_MARKET");
  });

  it("refuses the siphon word in a mining routine", () => {
    expect(() => loadRoutine("mining", withAction(miningRoutine, "SURVEY", "siphon"))).toThrow("action siphon is only for a siphon routine");
  });
});
