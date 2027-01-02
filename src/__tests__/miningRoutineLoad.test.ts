import { miningRoutine } from "../miningRoutine";
import { loadRoutine } from "../routine";

/** What the mining words refuse at load, and that the built-in routine cannot spin (meta#448). No database. */

const scout = (first: unknown) => ({
  do: [{ SCOUT_TRAVEL: first }, { SCOUT_REFRESH: { call: "readMarket", with: { place: "assignedMarket" } } }],
});
const goTo = (place: string) => ({ call: "goTo", with: { place } });

/** The built-in mining routine with `tasks` in place of its own of the same name. */
const mining = (tasks: Record<string, unknown>) => ({
  do: miningRoutine.do.map((entry) => {
    const [[name, body]] = Object.entries(entry);
    return { [name]: tasks[name] ?? body };
  }),
});

describe("loading a mining routine", () => {
  it("takes the built-in one", () => {
    expect(() => loadRoutine("mining", miningRoutine)).not.toThrow();
  });

  it.each([
    ["action", scout({ call: "sellHold" }), "routine scout: SCOUT_TRAVEL: action sellHold is only for a mining or siphon routine"],
    ["place", scout(goTo("bestMarket")), "routine scout: SCOUT_TRAVEL: place bestMarket is only for a mining or siphon routine"],
  ])("refuses a mining %s in another kind's routine", (_what, document, message) => {
    expect(() => loadRoutine("scout", document)).toThrow(message);
  });

  it("refuses a sale that the flight to market does not lead to", () => {
    const document = mining({ TRAVEL_TO_MARKET: { ...goTo("bestMarket"), then: "SURVEY" } });

    expect(() => loadRoutine("mining", document)).toThrow("routine mining: TRAVEL_TO_MARKET: a goTo must lead to SELL");
  });

  /** Load cannot refuse a routine that spins after a game call, so the built-in data is held to this. */
  it("leads from every switch to a call step or the end, whatever the ship holds", () => {
    const tasks = miningRoutine.do.flatMap((entry) => Object.entries(entry));
    const calls = tasks.filter(([, body]) => "call" in body).map(([name]) => name);
    const switches = tasks.flatMap(([, body]) => ("switch" in body ? [body.switch.flatMap((c) => Object.values(c))] : []));

    expect(switches).toHaveLength(2);
    for (const cases of switches) {
      expect(cases.at(-1)?.when).toBeUndefined();
      for (const { then } of cases) expect([...calls, "end"]).toContain(then);
    }
  });
});
