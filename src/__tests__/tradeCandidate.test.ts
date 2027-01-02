/** meta#483: what one ship would get out of one opportunity of market-service, by hand-worked cases. */

import type { ShipSnapshot, TradeOpportunity } from "../gameClients";
import { KNOB_DEFINITIONS, type KnobValues } from "../knobs";
import { contextOf } from "../planner";
import type { ScoringModel } from "../observations";
import { tradeCandidate, type TradeContext } from "../tradeCandidate";

const NOW = new Date("2027-01-02T12:00:00Z");
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

const ship = (fields: { at?: string; hold?: number; aboard?: { symbol: string; units: number }[] } = {}): ShipSnapshot => {
  const inventory = fields.aboard ?? [];
  return {
    symbol: "TRADER",
    nav: { systemSymbol: "X1-TEST", waypointSymbol: fields.at ?? "X1-TEST-A", status: "DOCKED", route: { origin: { symbol: "X1-TEST-A" }, destination: { symbol: "X1-TEST-A" }, departureTime: "", arrival: "" } },
    cooldown: { expiration: null },
    fuel: { current: 400, capacity: 400 },
    cargo: { capacity: fields.hold ?? 40, units: inventory.reduce((sum, i) => sum + i.units, 0), inventory },
  };
};

const opportunity = (fields: Partial<TradeOpportunity> = {}): TradeOpportunity => ({
  good: "COPPER",
  buyWaypointSymbol: "X1-TEST-A",
  sellWaypointSymbol: "X1-TEST-B",
  purchasePrice: 100,
  sellPrice: 150,
  buyTradeVolume: 60,
  sellTradeVolume: 60,
  buyReadAt: ago(1),
  sellReadAt: ago(1),
  ...fields,
});

const at = (symbol: string, x: number) => ({ symbol, type: "PLANET", x, y: 0, traits: [{ symbol: "MARKETPLACE" }] });

const context = (fields: { credits?: number; committed?: number; knobs?: Partial<KnobValues>; taken?: string[] } = {}): TradeContext => {
  const knobs = Object.fromEntries(KNOB_DEFINITIONS.map((d) => [d.name, d.default])) as KnobValues;
  const model = { speedUnitsPerHour: 30, transactOverheadHours: 0.1, fuelCreditsPerUnitDistance: 5 } as ScoringModel;
  const system = {
    waypoints: [at("X1-TEST-A", 0), at("X1-TEST-B", 20), at("X1-TEST-FAR", 5000)],
    refuelPoints: new Set(["X1-TEST-A", "X1-TEST-B"]),
    unreadMarkets: new Set<string>(),
    rows: new Map(),
    sites: new Map(),
  };
  const shared = { credits: fields.credits ?? 105_000, committedCredits: fields.committed ?? 0, knobs: { ...knobs, ...fields.knobs }, model };
  return { ...contextOf("X1-TEST", system, shared), now: NOW, taken: new Set(fields.taken ?? []) };
};

describe("tradeCandidate", () => {
  // 40 units cost 4,000 and bring 6,000, less 20 of distance at 5: 1,900 in 20/30 + 0.1 hours.
  it("gives the units, the profit after fuel and the hours", () => {
    const result = tradeCandidate(ship(), opportunity(), context());
    expect(result).toMatchObject({ units: 40, profit: 1900 });
    expect("hours" in result && result.hours).toBeCloseTo(0.7667, 3);
  });

  it.each([
    ["the free hold", ship({ hold: 40, aboard: [{ symbol: "ICE_WATER", units: 25 }] }), {}, {}, 15],
    ["the buying volume", ship(), { buyTradeVolume: 20 }, {}, 20],
    ["the selling volume", ship(), { sellTradeVolume: 30 }, {}, 30],
    // 10 % of the 25,000 above the floor of 5,000.
    ["the share of the credits above the floor", ship(), {}, { credits: 30_000 }, 25],
    ["what others have yet to spend", ship(), {}, { credits: 30_000, committed: 15_000 }, 10],
  ])("is limited by %s", (_limit, trader, prices, credits, units) => {
    expect(tradeCandidate(trader, opportunity(prices), context(credits))).toMatchObject({ units });
  });

  it.each([
    ["no-hold", ship({ hold: 0 }), {}, {}],
    ["already-aboard", ship({ aboard: [{ symbol: "COPPER", units: 1 }] }), {}, {}],
    ["not-enough-credits", ship(), {}, { credits: 5999 }],
    // 40 units and 100 of fuel do not fit what is left above the floor when a trade may spend all of it.
    ["not-enough-credits", ship(), {}, { credits: 9050, knobs: { "trade.maxCreditsShare": 100 } }],
    ["already-flown", ship(), {}, { taken: ["COPPER|X1-TEST-A"] }],
    // 4,000 of cost, 5,000 of revenue, 100 of fuel: 22.5 %.
    ["below-margin", ship(), { sellPrice: 125 }, { knobs: { "trade.minMarginPercent": 23 } }],
    // The fuel takes all of the 100 gained, and nothing is not a gain.
    ["below-margin", ship({ hold: 2 }), { sellPrice: 150 }, { knobs: { "trade.minMarginPercent": 0 } }],
    ["price-too-old", ship(), { buyReadAt: ago(31) }, {}],
    ["price-too-old", ship(), { sellReadAt: ago(31) }, {}],
    ["price-too-old", ship(), { buyReadAt: "soon" }, {}],
    // 20 units of distance to the buying market are 40 minutes: the selling price is older than 30 by then.
    ["price-too-old", ship({ at: "X1-TEST-B" }), {}, {}],
    ["unreachable", ship(), { sellWaypointSymbol: "X1-TEST-FAR" }, {}],
    ["unreachable", ship(), { buyWaypointSymbol: "X1-TEST-NOWHERE" }, {}],
  ])("refuses with %s", (reason, trader, prices, fields) => {
    expect(tradeCandidate(trader, opportunity(prices), context(fields))).toEqual({ reason });
  });

  it("buys at a margin of exactly what is asked", () => {
    expect(tradeCandidate(ship(), opportunity({ sellPrice: 125 }), context({ knobs: { "trade.minMarginPercent": 22.5 } }))).toMatchObject({ profit: 900 });
  });
});
