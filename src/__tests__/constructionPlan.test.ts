/** @file meta#589: which ships work on a site and with what, the one rule of evaluation, press, read and Live. */

import { leavingMembers, planConstruction, type PlanInput, type PlanMaterial, type PlanShip } from "../constructionPlan";
import { surveyConstruction, type SurveyInput } from "../constructionSurvey";
import type { WaypointSummary } from "../gameClients";

const ship = (symbol: string, over: Partial<PlanShip> = {}): PlanShip => ({
  symbol,
  member: null,
  eligible: true,
  startable: true,
  room: 40,
  aboard: () => 0,
  cargo: 0,
  score: null,
  reaches: () => true,
  ...over,
});
const material = (tradeSymbol: string, over: Partial<PlanMaterial> = {}): PlanMaterial => ({
  tradeSymbol,
  required: 100,
  fulfilled: 0,
  blocked: false,
  seller: { waypoint: "M", price: 10, volume: 20 },
  taken: 0,
  ...over,
});
const plan = (over: Partial<PlanInput> = {}) =>
  planConstruction({ number: 1, site: { complete: false, materials: [material("IRON")] }, ships: [ship("A")], money: 1_000_000, ...over });
const picked = (over: Partial<PlanInput>) => plan(over).picks.map((p) => p.shipSymbol);

describe("who works on the site", () => {
  it("takes as many as the number, and no third", () => {
    const answer = plan({ number: 2, ships: [ship("A"), ship("B"), ship("C")] });
    expect(answer.picks).toEqual([
      { shipSymbol: "A", tradeSymbol: "IRON", market: "M", units: 40, price: 10 },
      { shipSymbol: "B", tradeSymbol: "IRON", market: "M", units: 40, price: 10 },
    ]);
    expect(answer.waitingFor).toBeNull();
  });

  it("takes ships without work first, then those that earn least, then by symbol", () => {
    const ships = [ship("A", { score: 900 }), ship("B", { score: 100 }), ship("D"), ship("C")];
    expect(picked({ number: 3, ships })).toEqual(["C", "D", "B"]);
  });

  it("keeps a place for a lower earner that is still working, so the best earner does not get it by finishing first", () => {
    const ships = [ship("A", { score: 900 }), ship("B", { score: 100, startable: false })];
    const answer = plan({ number: 1, ships });
    expect(answer.picks).toEqual([]);
    expect(answer.waitingFor).toBeNull();
  });

  it("gives the places to the members first", () => {
    expect(picked({ ships: [ship("A"), ship("B", { member: "idle", score: 900 })] })).toEqual(["B"]);
    expect(picked({ ships: [ship("A"), ship("B", { member: "working", startable: false })] })).toEqual([]);
  });

  it("never takes a ship that is not eligible, or one that cannot reach", () => {
    const ships = [ship("A", { eligible: false }), ship("B", { reaches: () => false }), ship("C", { room: 0 })];
    const answer = plan({ ships });
    expect(answer.picks).toEqual([]);
    expect(answer.waitingFor).toBe("no-ship");
  });

  it("releases between-cycle members first, then empty ones, then by symbol from the end", () => {
    const members = [
      { shipSymbol: "A", working: true, loaded: false },
      { shipSymbol: "B", working: true, loaded: true },
      { shipSymbol: "C", working: true, loaded: false },
      { shipSymbol: "D", working: false, loaded: false },
    ];
    expect(leavingMembers(members, 4)).toEqual([]);
    expect(leavingMembers(members, 2)).toEqual(["D", "C"]);
    expect(leavingMembers(members, 0)).toEqual(["D", "C", "A", "B"]);
  });

  it("names the idle members over the number as leaving and picks none of them", () => {
    const answer = plan({ number: 0, ships: [ship("A", { member: "idle" })] });
    expect(answer).toEqual({ leaving: ["A"], picks: [], waitingFor: null });
  });
});

describe("what they bring", () => {
  it("takes the material with the smallest share fulfilled, the first by symbol on a tie", () => {
    const materials = [material("ZINC", { fulfilled: 10 }), material("FAB", { fulfilled: 50 }), material("GOLD", { fulfilled: 10 })];
    expect(plan({ site: { complete: false, materials } }).picks[0].tradeSymbol).toBe("GOLD");
  });

  it("leaves out a material without a seller, a blocked one and a finished one", () => {
    const materials = [material("A", { seller: null }), material("B", { blocked: true }), material("C", { fulfilled: 100 }), material("D", { fulfilled: 90 })];
    expect(plan({ site: { complete: false, materials } }).picks).toEqual([expect.objectContaining({ tradeSymbol: "D", units: 10 })]);
  });

  it("never gives out more than the site still needs, less what is on the way", () => {
    const site = { complete: false, materials: [material("IRON", { required: 90, taken: 20 })] };
    expect(plan({ number: 3, site, ships: [ship("A"), ship("B"), ship("C")] }).picks.map((p) => p.units)).toEqual([40, 30]);
  });

  it("brings what is aboard already, even with no money, at no cost", () => {
    const materials = [material("GOLD"), material("IRON", { fulfilled: 50 })];
    const ships = [ship("A", { room: 0, cargo: 40, aboard: (good) => (good === "IRON" ? 40 : 0) })];
    expect(plan({ site: { complete: false, materials }, ships, money: 0 }).picks).toEqual([
      { shipSymbol: "A", tradeSymbol: "IRON", market: "M", units: 40, price: 0 },
    ]);
  });

  it("picks only where the money above the floor pays the whole load and one batch more, and counts each pick's load", () => {
    const ships = [ship("A"), ship("B")];
    expect(picked({ number: 2, ships, money: 999 })).toEqual(["A"]);
    expect(picked({ number: 2, ships, money: 1000 })).toEqual(["A", "B"]);
    expect(plan({ money: 599 })).toEqual({ leaving: [], picks: [], waitingFor: "reserve-floor" });
  });

  it("does not send a ship with a blocked material aboard to the site again, nor buy at a seller without a trade volume", () => {
    const blocked = { complete: false, materials: [material("IRON", { blocked: true })] };
    expect(picked({ site: blocked, ships: [ship("A", { cargo: 10, aboard: () => 10 })] })).toEqual([]);
    expect(picked({ site: { complete: false, materials: [material("IRON", { seller: { waypoint: "M", price: 10, volume: null } })] } })).toEqual([]);
  });

  it("counts only a ship with an empty hold, or with nothing aboard but material the site still needs", () => {
    const iron = (n: number) => (good: string) => (good === "IRON" ? n : 0);
    const one = (over: Partial<PlanShip>) => picked({ site: { complete: false, materials: [material("IRON", { required: 30 })] }, ships: [ship("A", over)] });
    expect(one({ cargo: 30, room: 10 })).toEqual([]); // foreign goods only
    expect(one({ cargo: 40, room: 0, aboard: iron(7) })).toEqual([]); // material and foreign goods
    expect(one({ cargo: 31, room: 9, aboard: iron(31) })).toEqual([]); // more than the site needs
    expect(plan({ ships: [ship("A", { cargo: 30, room: 10, aboard: iron(30) })] }).picks).toMatchObject([{ units: 30, price: 0 }]);
  });

  it("says why places stay empty", () => {
    expect(plan({ site: null }).waitingFor).toBe("site-not-read");
    expect(plan({ site: { complete: false, materials: [material("A", { blocked: true })] } }).waitingFor).toBe("site-not-read");
    expect(plan({ site: { complete: false, materials: [material("A", { seller: null })] } }).waitingFor).toBe("no-seller");
    expect(plan({ ships: [] }).waitingFor).toBe("no-ship");
    expect(plan({ site: { complete: true, materials: [] } })).toEqual({ leaving: [], picks: [], waitingFor: null });
    expect(plan({ number: 0, site: null }).waitingFor).toBeNull();
  });
});

describe("the end of a site whose waypoint is no longer under construction", () => {
  const survey = async (waypoint: Partial<WaypointSummary>, site: { isComplete: boolean } | null) => {
    const read: string[] = [];
    const answer = await surveyConstruction({
      clients: {
        getStoredConstruction: (symbol: string) => {
          read.push(symbol);
          return Promise.resolve({ symbol, site });
        },
      },
      repo: { ships: () => Promise.resolve(1) },
      context: { systemSymbol: "X1-A", waypoints: [{ symbol: "X1-A-I1", type: "JUMP_GATE", isUnderConstruction: false, ...waypoint }] },
      fleet: [],
      rows: [],
      cycleState: () => "none",
    } as unknown as SurveyInput);
    return { ended: answer?.ended ?? null, read };
  };

  it("is complete where the jump gate's stored site says so", async () => {
    expect((await survey({}, { isComplete: true })).ended).toBe("complete");
  });

  it("is not said of a gate whose site was never read, or is stored incomplete", async () => {
    expect((await survey({}, null)).ended).toBeNull();
    expect((await survey({}, { isComplete: false })).ended).toBeNull();
  });

  it("asks nothing about another waypoint, or a gate that never said whether it is built", async () => {
    expect(await survey({ type: "PLANET" }, { isComplete: true })).toEqual({ ended: null, read: [] });
    expect(await survey({ isUnderConstruction: undefined }, { isComplete: true })).toEqual({ ended: null, read: [] });
  });
});
