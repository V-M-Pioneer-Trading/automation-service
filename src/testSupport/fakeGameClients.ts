import type { GameClients, MarketData, UnlabelledClients } from "../gameClients";
import { isMarketplace } from "../refuelPoints";

/**
 * The test adapter for the `GameClients` seam.
 *
 * `GameClients` is the one place this service talks to agent-, fleet- and
 * navigation-service, so it is exactly the seam a test should substitute at.
 * Seven suites instead stood up three real HTTP stub servers each and drove the
 * scheduler through them — which is a seam with one adapter in production and
 * one hand-rolled imitation per test file, rather than a seam with two.
 *
 * Promoted from `__tests__/taskFsm.test.ts`, where this shape was already the
 * fastest and least flaky file in the suite.
 *
 * **Unstubbed calls reject rather than returning undefined.** A test declares
 * the calls it expects; anything else is a loud failure naming the method,
 * instead of a silent `undefined` that surfaces three awaits later as
 * something unrelated.
 *
 * One call follows from two others: a system's stored markets (meta#480) are the rows the suite's `getStoredMarket`
 * holds for the waypoints its `getSystemWaypoints` lists, unless the suite stubs `getStoredMarkets` itself.
 */
export const fakeGameClients = (stubs: Partial<FakeClients>): FakeClients => {
  const fake: FakeClients = new Proxy(stubs as FakeClients, {
    get: (target, prop: string) => {
      if (prop in target) return target[prop as keyof FakeClients];
      if (prop === "getStoredMarkets" && "getStoredMarket" in target && "getSystemWaypoints" in target) {
        return async (system: string) =>
          storedMarketsOf(target.getStoredMarket, (await target.getSystemWaypoints(system)).filter(isMarketplace))();
      }
      // A labelled client is the same fake: what the label puts on the wire is workLabel.test.ts's, over the real clients.
      if (prop === "forWork") return () => fake;
      return () => Promise.reject(new Error(`unexpected client call: ${prop}`));
    },
  });
  return fake;
};

/** The system read over a suite's per-waypoint rows: every row it holds for `waypoints`, failing where one does. */
export const storedMarketsOf =
  (row: (symbol: string) => Promise<MarketData | null>, waypoints: readonly (string | { symbol: string })[]) => async (): Promise<MarketData[]> =>
    (await Promise.all(waypoints.map((w) => row(typeof w === "string" ? w : w.symbol)))).filter((market) => market !== null);

/** Both sides of the seam at once, so one fake serves whichever a test hands it to. */
export type FakeClients = GameClients & UnlabelledClients;
