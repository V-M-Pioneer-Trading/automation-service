import { contractRoutine } from "../contractRoutine";
import { loadRoutine } from "../routine";

/** What the contract words and the rule about `goTo` refuse at load (meta#447). No database. */

const goTo = (place: string, then?: string) => ({ call: "goTo", with: { place }, ...(then === undefined ? {} : { then }) });

/** The built-in contract routine with `tasks` in place of its own of the same name. */
const contract = (tasks: Record<string, unknown>) => ({
  do: contractRoutine.do.map((entry) => {
    const [[name, body]] = Object.entries(entry);
    return { [name]: tasks[name] ?? body };
  }),
});
const scout = (first: unknown, second: unknown) => ({ do: [{ SCOUT_TRAVEL: first }, { SCOUT_REFRESH: second }] });
const refresh = { call: "readMarket", with: { place: "assignedMarket" }, then: "end" };

describe("loading a contract routine", () => {
  it("takes the built-in one", () => {
    expect(() => loadRoutine("contract", contractRoutine)).not.toThrow();
  });

  it.each([
    [
      "a place for an action that takes none",
      contract({ CONTRACT_DELIVER: { call: "deliver", with: { place: "contractDestination" } } }),
      "routine contract: CONTRACT_DELIVER: unknown key with",
    ],
    [
      "a switch after a goTo",
      contract({ CONTRACT_TRAVEL_TO_MARKET: goTo("contractMarket", "moreOwed") }),
      "routine contract: CONTRACT_TRAVEL_TO_MARKET: a goTo must lead to CONTRACT_PURCHASE",
    ],
    [
      "a goTo followed by another step than the one after its flight",
      contract({ CONTRACT_TRAVEL_TO_DESTINATION: goTo("contractDestination", "CONTRACT_FULFILL") }),
      "routine contract: CONTRACT_TRAVEL_TO_DESTINATION: a goTo must lead to CONTRACT_DELIVER",
    ],
    [
      "a goTo that ends the routine",
      contract({ CONTRACT_TRAVEL_TO_MARKET: goTo("contractMarket", "end") }),
      "routine contract: CONTRACT_TRAVEL_TO_MARKET: a goTo must lead to CONTRACT_PURCHASE",
    ],
    [
      "a goTo in a step no flight starts from",
      contract({ CONTRACT_DELIVER: goTo("contractDestination") }),
      "routine contract: CONTRACT_DELIVER: a goTo must lead to a phase that follows a flight",
    ],
  ])("refuses %s", (_what, document, message) => {
    expect(() => loadRoutine("contract", document)).toThrow(message);
  });

  it.each([
    ["action", scout({ call: "buyOwed" }, refresh), "routine scout: SCOUT_TRAVEL: action buyOwed is only for a contract routine"],
    ["place", scout(goTo("contractMarket"), refresh), "routine scout: SCOUT_TRAVEL: place contractMarket is only for a contract routine"],
    [
      "condition",
      { do: [...scout(goTo("assignedMarket"), refresh).do, { check: { switch: [{ only: { when: "contractDelivered", then: "end" } }] } }] },
      "routine scout: check: condition contractDelivered is only for a contract routine",
    ],
  ])("refuses a contract %s in another kind's routine", (_what, document, message) => {
    expect(() => loadRoutine("scout", document)).toThrow(message);
  });

  it("does not hold a scout's goTo to the step after its flight", () => {
    const document = {
      do: [{ SCOUT_TRAVEL: goTo("assignedMarket") }, { on: { switch: [{ always: { then: "SCOUT_REFRESH" } }] } }, { SCOUT_REFRESH: refresh }],
    };

    expect(() => loadRoutine("scout", document)).not.toThrow();
  });
});
