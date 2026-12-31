/**
 * The contract routine (meta#447). Data only, checked at load like every built-in. Its own file, apart from
 * `builtInRoutines.ts`, so that a test replaces one routine without the other.
 */

import type { Routine } from "./routine";

/**
 * Buy what is owed and deliver it until all is delivered, then fulfil. Docking, topping up and waiting belong to the
 * actions. The switch ends in a case without `when` that leads to a step: it can never spin after a delivery, whose
 * result would be lost.
 */
export const contractRoutine: Routine = {
  do: [
    { CONTRACT_TRAVEL_TO_MARKET: { call: "goTo", with: { place: "contractMarket" } } },
    { CONTRACT_PURCHASE: { call: "buyOwed" } },
    { CONTRACT_TRAVEL_TO_DESTINATION: { call: "goTo", with: { place: "contractDestination" } } },
    { CONTRACT_DELIVER: { call: "deliver" } },
    {
      moreOwed: {
        switch: [
          { delivered: { when: "contractDelivered", then: "CONTRACT_FULFILL" } },
          { owed: { then: "CONTRACT_TRAVEL_TO_MARKET" } },
        ],
      },
    },
    { CONTRACT_FULFILL: { call: "fulfil", then: "end" } },
  ],
};
