/**
 * The routines the service ships with (meta#425). Data only: the words are in `routine.ts`, which checks them when
 * a routine is loaded, so a bad one stops the service at startup.
 */

import type { Routine } from "./routine";

/** Fly to the assigned market and read it. `readMarket` docks and tops the tank up itself. */
export const scoutRoutine: Routine = {
  do: [
    { SCOUT_TRAVEL: { call: "goTo", with: { place: "assignedMarket" } } },
    { SCOUT_REFRESH: { call: "readMarket", with: { place: "assignedMarket" }, then: "end" } },
  ],
};

/**
 * The siphon routine (meta#515): mining without a survey. A switch is passed only after a decision, and ends in a case
 * without `when`, as in `miningRoutine`.
 */
export const siphonRoutine: Routine = {
  do: [
    { SIPHON_TRAVEL: { call: "goTo", with: { place: "assignedField" } } },
    { SIPHON_EXTRACT: { call: "siphon" } },
    { SIPHON_TRAVEL_TO_MARKET: { call: "goTo", with: { place: "bestMarket" } } },
    { SIPHON_SELL: { call: "sellHold" } },
    {
      emptying: {
        switch: [{ empty: { when: "holdEmpty", then: "end" } }, { more: { then: "SIPHON_TRAVEL_TO_MARKET" } }],
      },
    },
  ],
};
