/**
 * @file Which ships work on a site and with what (meta#589). Pure: stored facts in, the same answer out. Evaluation, the
 * press and the construction read ask it (and Live will), so they cannot differ.
 */

export type SiteWaitingReason = "site-not-read" | "no-seller" | "reserve-floor" | "no-ship";

export interface PlanMaterial {
  tradeSymbol: string;
  required: number;
  /** The highest count known. */
  fulfilled: number;
  /** The site refused it, or a supply may be missing from the count: not until the site is read. */
  blocked: boolean;
  /** The cheapest known seller in the system. */
  seller: { waypoint: string; price: number; volume: number | null } | null;
  /** Units the members' cycles under way still mean to bring. */
  taken: number;
}

export interface PlanShip {
  symbol: string;
  /** `working`: its cycle is under way. `idle`: a member between two cycles. */
  member: "working" | "idle" | null;
  /** May hold a place, now or when its task ends: not manual, pinned or in a confirmed cycle, and with a hold to use. */
  eligible: boolean;
  /** Has no task now. */
  startable: boolean;
  /** Free units of the hold. */
  room: number;
  /** Units in the hold, of any good. */
  cargo: number;
  /** Units of a good aboard. */
  aboard: (tradeSymbol: string) => number;
  /** What the planner would earn with it, per hour; null when it finds no work. */
  score: number | null;
  /** Can fly from where it is to the seller (null: none), on to the site, and leave it again. */
  reaches: (market: string | null) => boolean;
}

export interface PlanInput {
  number: number;
  /** Null where nobody has read the site. */
  site: { complete: boolean; materials: PlanMaterial[] } | null;
  ships: PlanShip[];
  /** Credits above the reserve floor and everything already committed. */
  money: number;
}

export interface Pick {
  shipSymbol: string;
  tradeSymbol: string;
  /** Null where nothing is to be bought and no seller is known. */
  market: string | null;
  /** Units the cycle means to bring, those aboard included. */
  units: number;
  price: number;
}

export interface Plan {
  /** Members that hold no place any more. */
  leaving: string[];
  /** Ships without a task that a cycle would start for now. */
  picks: Pick[];
  /** Why places stay empty; null where none does, or nothing says why. */
  waitingFor: SiteWaitingReason | null;
}

export interface Member {
  shipSymbol: string;
  working: boolean;
  /** Some of its material is aboard. */
  loaded: boolean;
}

/** The members over the number: those between cycles first, then those with nothing aboard, then by symbol from the end. */
export function leavingMembers(members: Member[], number: number): string[] {
  const order = [...members].sort(
    (a, b) => Number(a.working) - Number(b.working) || Number(a.loaded) - Number(b.loaded) || b.shipSymbol.localeCompare(a.shipSymbol)
  );
  return order.slice(0, Math.max(0, members.length - number)).map((m) => m.shipSymbol);
}

/** Members first, then ships without work, then those that earn least, then by symbol. */
const rank = (a: PlanShip, b: PlanShip): number =>
  Number(a.member === null) - Number(b.member === null) ||
  Number(a.score !== null) - Number(b.score !== null) ||
  (a.score ?? 0) - (b.score ?? 0) ||
  a.symbol.localeCompare(b.symbol);

const shareOf = (m: PlanMaterial): number => (m.required > 0 ? m.fulfilled / m.required : 1);

export function planConstruction({ number, site, ships, money }: PlanInput): Plan {
  const materials = [...(site?.materials ?? [])].sort((a, b) => shareOf(a) - shareOf(b) || a.tradeSymbol.localeCompare(b.tradeSymbol));
  const loaded = (ship: PlanShip): boolean => materials.some((m) => ship.aboard(m.tradeSymbol) > 0);
  const leaving = leavingMembers(
    ships.flatMap((s) => (s.member === null ? [] : [{ shipSymbol: s.symbol, working: s.member === "working", loaded: loaded(s) }])),
    number
  );
  const picks: Pick[] = [];
  const answer = (waitingFor: SiteWaitingReason | null): Plan => ({ leaving, picks, waitingFor });
  let free = number - ships.filter((s) => s.member === "working" && !leaving.includes(s.symbol)).length;
  if (free <= 0 || site?.complete === true) return answer(null);
  if (site === null) return answer("site-not-read");

  /** Units of each material nobody means to bring yet. */
  const open = new Map(materials.map((m) => [m.tradeSymbol, Math.max(0, m.required - m.fulfilled - m.taken)]));
  const left = (m: PlanMaterial): number => open.get(m.tradeSymbol) ?? 0;
  const buyable = (): PlanMaterial[] => materials.filter((m) => m.seller !== null && !m.blocked && left(m) > 0);
  const anythingToBuy = buyable().length > 0;
  let rest = money;
  let short = false as boolean; // set inside pickFor

  const pickFor = (ship: PlanShip): Pick | null => {
    // A ship counts with an empty hold, or with nothing aboard but material the site still needs, which it delivers
    // first. Anything else would stay in the hold for good and shrink every load.
    const held = materials.filter((m) => ship.aboard(m.tradeSymbol) > 0 && !m.blocked && ship.aboard(m.tradeSymbol) <= left(m));
    if (held.reduce((sum, m) => sum + ship.aboard(m.tradeSymbol), 0) < ship.cargo) return null;
    const aboard = held.at(0);
    if (aboard !== undefined) {
      const market = aboard.seller?.waypoint ?? null;
      if (!ship.reaches(null)) return null;
      const units = ship.aboard(aboard.tradeSymbol);
      return { shipSymbol: ship.symbol, tradeSymbol: aboard.tradeSymbol, market, units, price: 0 };
    }
    for (const material of buyable()) {
      const { seller, tradeSymbol } = material;
      const units = Math.min(ship.room, left(material));
      if (seller === null || units <= 0 || !ship.reaches(seller.waypoint)) continue;
      // A purchase needs one batch above the floor; a start needs the whole load and one batch more. With the two at the
      // same line, money that hovers there starts and releases the ship over and over.
      const load = units * seller.price;
      if (load + Math.min(units, seller.volume ?? units) * seller.price > rest) {
        short = true;
        continue;
      }
      rest -= load;
      return { shipSymbol: ship.symbol, tradeSymbol, market: seller.waypoint, units, price: seller.price };
    }
    return null;
  };

  for (const ship of ships.filter((s) => s.member !== "working" && s.eligible && !leaving.includes(s.symbol)).sort(rank)) {
    if (free <= 0) break;
    // A ship still on other work holds its place until that ends.
    if (!ship.startable) {
      if (anythingToBuy) free--;
      continue;
    }
    const pick = pickFor(ship);
    if (pick === null) continue;
    open.set(pick.tradeSymbol, (open.get(pick.tradeSymbol) ?? 0) - pick.units);
    picks.push(pick);
    free--;
  }
  if (free <= 0) return answer(null);

  const needed = materials.filter((m) => m.fulfilled < m.required);
  if (!anythingToBuy) {
    if (needed.some((m) => m.blocked && m.seller !== null)) return answer("site-not-read");
    return answer(needed.some((m) => m.seller === null) ? "no-seller" : null);
  }
  if (short) return answer("reserve-floor");
  // Every unit is on its way already.
  return answer(buyable().length === 0 ? null : "no-ship");
}
