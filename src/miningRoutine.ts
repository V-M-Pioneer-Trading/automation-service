/**
 * The mining routine (meta#448). Data only, checked at load like every built-in. Its own file, apart from
 * `builtInRoutines.ts`, so that a test replaces one routine without the other.
 */

import type { Routine } from "./routine";

/**
 * Survey and extract until the hold is full, then sell until it is empty. Cooldowns, orbit, dock and the fuel top-up
 * belong to the actions, and a sale stays on its step. So no switch is passed after a game call: each follows only a
 * decision, and ends in a case without `when` that leads to a step or to the end.
 */
export const miningRoutine: Routine = {
  do: [
    { TRAVEL_TO_ASTEROID: { call: "goTo", with: { place: "assignedField" } } },
    { SURVEY: { call: "survey" } },
    { EXTRACT: { call: "extract" } },
    {
      filling: {
        switch: [{ full: { when: "cargoFull", then: "TRAVEL_TO_MARKET" } }, { room: { then: "SURVEY" } }],
      },
    },
    { TRAVEL_TO_MARKET: { call: "goTo", with: { place: "bestMarket" } } },
    { SELL: { call: "sellHold" } },
    {
      emptying: {
        switch: [{ empty: { when: "holdEmpty", then: "end" } }, { more: { then: "TRAVEL_TO_MARKET" } }],
      },
    },
  ],
};
