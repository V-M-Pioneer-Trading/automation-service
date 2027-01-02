/**
 * @file The built-in siphon routine (meta#515), data only. Its own file, as mining's, so a test replaces one without the
 * others.
 */

import type { Routine } from "./routine";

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
