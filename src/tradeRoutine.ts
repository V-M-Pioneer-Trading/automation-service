/** The built-in trading routine (meta#483), data only. */

import type { Routine } from "./routine";

/**
 * One trip: fly to the buying market, buy batch by batch, and where anything was bought fly to the selling market and
 * sell it all. The one reroute and the waits belong to the actions.
 */
export const tradeRoutine: Routine = {
  do: [
    { TRADE_TRAVEL_TO_BUY: { call: "goTo", with: { place: "tradeBuyMarket" } } },
    { TRADE_BUY: { call: "buyTradeBatch" } },
    { bought: { switch: [{ nothing: { when: "nothingBought", then: "end" } }, { some: { then: "TRADE_TRAVEL_TO_SELL" } }] } },
    { TRADE_TRAVEL_TO_SELL: { call: "goTo", with: { place: "tradeSellMarket" } } },
    { TRADE_SELL: { call: "sellTradeBatch", then: "end" } },
  ],
};
