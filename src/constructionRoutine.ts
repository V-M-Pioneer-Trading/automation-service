/** The construction routine (meta#589). Data only, checked at load like every built-in. */

import type { Routine } from "./routine";

/**
 * One cycle: fly to the seller, buy the material, fly to the site, supply it. Docking, topping up and waiting belong to
 * the actions. The end keeps the ship a member of the site; a release is the actions' own.
 */
export const constructionRoutine: Routine = {
  do: [
    { CONSTRUCTION_TRAVEL_TO_MARKET: { call: "goTo", with: { place: "constructionSeller" } } },
    { CONSTRUCTION_BUY: { call: "buyMaterial" } },
    { CONSTRUCTION_TRAVEL_TO_SITE: { call: "goTo", with: { place: "constructionSite" } } },
    { CONSTRUCTION_SUPPLY: { call: "supplySite", then: "end" } },
  ],
};
