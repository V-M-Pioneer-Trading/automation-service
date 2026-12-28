import { loadRoutine } from "../routine";

/** What a routine is refused for at load (meta#425), and that a refused built-in stops the service. No database. */

const travel = { call: "goTo", with: { place: "assignedMarket" } };
const refresh = { call: "readMarket", with: { place: "assignedMarket" }, then: "end" };

/** A good scout routine, with `tasks` in place of or beside its own two. */
const routine = (tasks: Record<string, unknown> = {}) => ({
  do: Object.entries({ SCOUT_TRAVEL: travel, SCOUT_REFRESH: refresh, ...tasks }).map(([name, body]) => ({ [name]: body })),
});
const check = (rule: Record<string, unknown>) => ({ check: { switch: [{ only: rule }] } });

describe("loading a routine", () => {
  it("takes the good one", () => {
    expect(() => loadRoutine("scout", routine(check({ when: "cargoFull", then: "end" })))).not.toThrow();
  });

  it.each([
    ["an unknown task type", routine({ check: { fork: {} } }), "routine scout: check: unknown task type fork"],
    ["an unknown key", routine({ SCOUT_TRAVEL: { ...travel, if: "x" } }), "routine scout: SCOUT_TRAVEL: unknown key if"],
    ["an unknown action", routine({ SCOUT_TRAVEL: { ...travel, call: "warp" } }), "routine scout: SCOUT_TRAVEL: unknown action warp"],
    ["an unknown condition", routine(check({ when: "cargoEmpty", then: "end" })), "routine scout: check: unknown condition cargoEmpty"],
    [
      "an unknown place",
      routine({ SCOUT_TRAVEL: { ...travel, with: { place: "home" } } }),
      "routine scout: SCOUT_TRAVEL: unknown place home",
    ],
    ["a jump to no task", routine(check({ then: "SCOUT_TRAVLE" })), "routine scout: check: unknown jump target SCOUT_TRAVLE"],
    ["the exit directive", routine(check({ then: "exit" })), "routine scout: check: unknown jump target exit"],
    ["a misspelt step name", routine({ SCOUT_REFRSH: refresh }), "routine scout: SCOUT_REFRSH: not a phase of a scout task"],
    ["a reserved task name", routine({ end: check({ then: "end" }).check }), "routine scout: end: reserved task name end"],
    ["a duplicate name", { do: [...routine().do, { SCOUT_TRAVEL: travel }] }, "routine scout: SCOUT_TRAVEL: duplicate task name SCOUT_TRAVEL"],
    ["an action without its place", routine({ SCOUT_TRAVEL: { call: "goTo" } }), "routine scout: SCOUT_TRAVEL: expected an object"],
    ["a phase with no step", { do: [{ SCOUT_TRAVEL: travel }] }, "routine scout: SCOUT_REFRESH: a phase with no call task"],
  ])("refuses %s", (_what, document, message) => {
    expect(() => loadRoutine("scout", document)).toThrow(message);
  });
});

describe("a built-in routine with a bad word", () => {
  afterEach(() => {
    jest.dontMock("../builtInRoutines");
    jest.resetModules();
  });

  it("stops the service at startup", async () => {
    jest.resetModules();
    jest.doMock("../builtInRoutines", () => ({
      scoutRoutine: { do: [{ SCOUT_TRAVEL: { call: "warp", with: { place: "assignedMarket" } } }] },
    }));

    await expect(import("../server")).rejects.toThrow("routine scout: SCOUT_TRAVEL: unknown action warp");
  }, 30_000); // the whole server is compiled here: seconds on a cold cache
});
