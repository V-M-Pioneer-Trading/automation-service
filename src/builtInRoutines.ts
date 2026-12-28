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
