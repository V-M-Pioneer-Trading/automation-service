/**
 * @file A game as agent-, fleet- and navigation-service answer it, for suites that run the real game clients against
 * one recording HTTP stub (meta#476's labels, meta#484's confirmed cycles).
 */
import type { SurveyData } from "../gameClients";
import type { FakeClock } from "./fakeClock";
import type { Recorded } from "./stubServers";

export const SHIP = "MINING-1";
export const MARKET = "X1-TEST-MARKET";
export const BELT = "X1-TEST-BELT";
export const DEST = "X1-TEST-DEST";
export const CONTRACT = "cmcontract0000000000000001";
export const T0 = new Date("2026-01-01T00:00:00Z");

const shipAtMarket = (symbol: string) => ({
  symbol,
  nav: { systemSymbol: "X1-TEST", waypointSymbol: MARKET, status: "DOCKED", flightMode: "CRUISE", route: { arrival: T0.toISOString() } },
  cooldown: { expiration: null },
  fuel: { current: 100, capacity: 100 },
  cargo: { units: 0, capacity: 40, inventory: [] as { symbol: string; units: number }[] },
});
export type WorldShip = ReturnType<typeof shipAtMarket>;

const contractOwing = (id: string, accepted: boolean) => ({
  id,
  factionSymbol: "COSMIC",
  type: "PROCUREMENT",
  terms: {
    deadline: "2027-06-01T00:00:00Z",
    payment: { onAccepted: 1000, onFulfilled: 90_000 },
    deliver: [{ tradeSymbol: "IRON_ORE", destinationSymbol: DEST, unitsRequired: 100, unitsFulfilled: 0 }],
  },
  accepted,
  fulfilled: false,
  expiration: "2027-07-01T00:00:00Z",
  deadlineToAccept: "2027-02-01T00:00:00Z",
});

export interface Fault {
  action: string;
  nth?: number;
  ship?: string;
  /** The game carried it out although the answer is a failure. */
  carried?: boolean;
  /** The stored copy learns of it only on the next reconcile. */
  late?: boolean;
  status?: number;
  body?: unknown;
}

export interface Answer {
  status: number;
  body: unknown;
  until?: Promise<void>;
}

/** One market selling FUEL and IRON_ORE, a field, a delivery point, one contract, and ships (`SHIP` from the start). */
export class World {
  readonly ships = new Map<string, WorldShip>([[SHIP, shipAtMarket(SHIP)]]);
  contract = contractOwing(CONTRACT, true);
  /** Contracts in the copy besides `contract`, for an offer nobody accepted. */
  readonly offers: ReturnType<typeof contractOwing>[] = [];
  /** The type the field is listed with; the planner does not mine an `ASTEROID_BASE`. */
  fieldType = "ASTEROID_BASE";
  /** Actions (`purchase`, `sell`) the game executes and whose answer is lost, without the copy learning of it. */
  readonly lost = new Set<string>();
  /** Actions the game refuses, with the status it refuses them with. */
  readonly refused = new Map<string, number>();
  /** One-shot faults of a POST (meta#606), each for the `nth` send of its action. */
  readonly faults: Fault[] = [];
  /** Actions that succeed and whose update of the stored copy is dropped. */
  readonly dropped = new Set<string>();
  /** The stored copy of a ship where it lags the game, until the next reconcile (meta#606). */
  readonly stale = new Map<string, WorldShip>();
  lastReconciledAt: string = T0.toISOString();
  /** The stored contracts cannot be read (meta#601). */
  contractsUnread = false;
  /** The market's trade volume for IRON_ORE; unset, the stored row shows none. */
  volume: number | undefined;
  credits = 1_000_000;
  /** Set: a purchase the game carries out leaves the balance at once. */
  chargesPurchases = false;
  /** Runs after a read was answered, with its path: what happens between two reads. */
  afterRead: ((url: string) => void) | undefined;
  /** What the game did, whatever was answered. */
  unitsBought = 0;
  unitsSold = 0;
  private readonly sends = new Map<string, number>();
  private readonly holds = new Map<string, Promise<void>>();
  private readonly releases: (() => void)[] = [];

  constructor(private readonly clock: FakeClock) {}

  get ship(): WorldShip {
    const ship = this.ships.get(SHIP);
    if (ship === undefined) throw new Error("no ship");
    return ship;
  }
  addShip(symbol: string): WorldShip {
    const ship = shipAtMarket(symbol);
    this.ships.set(symbol, ship);
    return ship;
  }
  addOffer(id: string): void {
    this.offers.push(contractOwing(id, false));
  }
  reconcile(): void {
    this.stale.clear();
    this.lastReconciledAt = this.clock.now().toISOString();
  }
  private freeze(symbol: string): void {
    const ship = this.ships.get(symbol);
    if (ship !== undefined && !this.stale.has(symbol)) this.stale.set(symbol, structuredClone(ship));
  }
  private view(symbol: string): WorldShip | undefined {
    return this.stale.get(symbol) ?? this.ships.get(symbol);
  }
  load(ship: WorldShip, units: number): void {
    ship.cargo.units = units;
    ship.cargo.inventory = units > 0 ? [{ symbol: "IRON_ORE", units }] : [];
  }
  /** The next call of `action` is answered only after the returned release. */
  hold(action: string): () => void {
    let release!: () => void;
    this.holds.set(action, new Promise<void>((resolve) => (release = resolve)));
    this.releases.push(release);
    return release;
  }
  releaseAll(): void {
    for (const release of this.releases) release();
  }

  answer = (req: Recorded): Answer => {
    const url = req.url.split("?")[0];
    const action = /^\/(?:ships|contracts)\/[^/]+\/([a-z]+)/.exec(url)?.[1];
    if (req.method === "POST" && action !== undefined) {
      const until = this.holds.get(action);
      this.holds.delete(action);
      const nth = (this.sends.get(action) ?? 0) + 1;
      this.sends.set(action, nth);
      const symbol = /^\/ships\/([^/]+)\//.exec(url)?.[1] ?? "";
      const at = this.faults.findIndex((f) => f.action === action && (f.nth === undefined || f.nth === nth) && (f.ship === undefined || f.ship === symbol));
      if (at >= 0) {
        const [fault] = this.faults.splice(at, 1);
        if (fault.carried === true) {
          if (fault.late === true) this.freeze(symbol);
          this.play(req, url);
        }
        return { status: fault.status ?? 503, body: fault.body ?? { error: { message: "lost" } }, until };
      }
      if (this.dropped.has(action)) this.freeze(symbol);
      const status = this.refused.get(action);
      if (status !== undefined) return { status, body: { error: { message: "refused" } }, until };
      if (this.lost.has(action)) return { status: 503, body: { error: { message: "lost" } }, until };
      return { ...this.play(req, url), until };
    }
    // The answer is a copy of what was true when it was read.
    const answer = this.play(req, url);
    const read = { ...answer, body: structuredClone(answer.body) };
    this.afterRead?.(url);
    return read;
  };

  private play(req: Recorded, url: string): Answer {
    const ok = (body: unknown) => ({ status: 200, body });
    const sent = (req.body.length > 0 ? JSON.parse(req.body) : {}) as { units?: number; waypointSymbol?: string; shipSymbol?: string };
    for (const { nav } of this.ships.values()) {
      if (nav.status === "IN_TRANSIT" && this.clock.now() >= new Date(nav.route.arrival)) nav.status = "IN_ORBIT";
    }
    if (url === "/earnings/cycles") return { status: 204, body: {} };
    if (url === "/copy") return ok({ lastReconciledAt: this.lastReconciledAt, latestDifferenceId: 0 });
    if (url === "/copy/differences") return ok([]);
    if (url === "/copy/ships") return ok([...this.ships.keys()].map((s) => this.view(s)));
    if (url.startsWith("/copy/ships/")) return ok(this.view(url.slice("/copy/ships/".length)));
    if (url === "/copy/agent") return ok({ credits: this.credits });
    if (url === "/copy/contracts" && this.contractsUnread) return { status: 503, body: { error: { message: "no copy" } } };
    if (url === "/copy/contracts") return ok([this.contract, ...this.offers]);
    if (url === "/systems") return ok({ data: [{ symbol: "X1-TEST", charted: true }] });
    if (url === "/systems/X1-TEST/waypoints") {
      return ok({
        data: [
          { symbol: MARKET, type: "PLANET", x: 0, y: 0, traits: [{ symbol: "MARKETPLACE" }] },
          { symbol: BELT, type: this.fieldType, x: 10, y: 0, traits: [] },
          { symbol: DEST, type: "PLANET", x: 20, y: 0, traits: [] },
        ],
      });
    }
    const market = { symbol: MARKET, exchange: [{ symbol: "FUEL" }], tradeGoods: [{ symbol: "IRON_ORE", sellPrice: 50, purchasePrice: 10, ...(this.volume === undefined ? {} : { tradeVolume: this.volume }) }] };
    if (url.startsWith("/waypoints/")) return ok(market);
    if (url === "/systems/X1-TEST/markets") return ok({ systemSymbol: "X1-TEST", markets: [market] });
    if (url === "/copy/reconcile") return ok({ lastReconciledAt: T0.toISOString() });
    const contract = /^\/contracts\/([^/]+)\/(\w+)$/.exec(url);
    if (contract !== null) return this.playContract(contract[1], contract[2], sent);
    const order = /^\/ships\/([^/]+)\/(.+)$/.exec(url);
    const ship = order === null ? undefined : this.ships.get(order[1]);
    if (order === null || ship === undefined) return { status: 404, body: { error: "not found" } };
    return this.playShip(ship, order[2], sent);
  }

  private playContract(id: string, action: string, sent: { units?: number; shipSymbol?: string }): Answer {
    const ok = (body: unknown) => ({ status: 200, body });
    const contract = [this.contract, ...this.offers].find((c) => c.id === id);
    if (contract === undefined) return { status: 404, body: { error: "not found" } };
    // The game takes nothing for a contract past its deadline (meta#601).
    if (action !== "accept" && this.clock.now() >= new Date(contract.terms.deadline)) {
      return { status: 400, body: { error: { message: "Contract has expired." } } };
    }
    switch (action) {
      case "deliver": {
        const ship = this.ships.get(sent.shipSymbol ?? SHIP) ?? this.ship;
        contract.terms.deliver[0].unitsFulfilled += sent.units ?? 0;
        this.load(ship, ship.cargo.units - (sent.units ?? 0));
        break;
      }
      case "fulfill":
        contract.fulfilled = true;
        break;
      case "accept":
        contract.accepted = true;
        break;
    }
    return ok({ agent: { credits: 1_000_000 }, contract });
  }

  private playShip(ship: WorldShip, action: string, sent: { units?: number; waypointSymbol?: string }): Answer {
    const ok = (body: unknown) => ({ status: 200, body });
    const { nav } = ship;
    const soon = () => new Date(this.clock.now().getTime() + 1000).toISOString();
    switch (action) {
      case "orbit":
        nav.status = "IN_ORBIT";
        return ok({ data: { nav } });
      case "dock":
        nav.status = "DOCKED";
        return ok({ data: { nav } });
      case "navigate":
        nav.status = "IN_TRANSIT";
        nav.waypointSymbol = sent.waypointSymbol ?? "";
        nav.route = { arrival: soon() };
        ship.fuel.current -= 10;
        return ok({ data: { nav } });
      case "refuel":
        ship.fuel.current = ship.fuel.capacity;
        return ok({ data: { transaction: { units: 1, totalPrice: 70 } } });
      case "survey": {
        const survey: SurveyData = {
          signature: "S-1",
          symbol: BELT,
          deposits: [{ symbol: "IRON_ORE" }],
          expiration: "2027-01-01T00:00:00Z",
          size: "SMALL",
        };
        return ok({ data: { surveys: [survey], cooldown: { expiration: soon() } } });
      }
      case "extract/survey":
        this.load(ship, ship.cargo.capacity);
        return ok({ data: { extraction: { yield: { symbol: "IRON_ORE", units: ship.cargo.capacity } }, cooldown: { expiration: soon() } } });
      case "sell":
        this.load(ship, ship.cargo.units - (sent.units ?? 0));
        this.unitsSold += sent.units ?? 0;
        return ok({ data: { transaction: { totalPrice: (sent.units ?? 0) * 50 } } });
      case "purchase":
        this.load(ship, ship.cargo.units + (sent.units ?? 0));
        this.unitsBought += sent.units ?? 0;
        if (this.chargesPurchases) this.credits -= (sent.units ?? 0) * 10;
        return ok({ data: { transaction: { totalPrice: (sent.units ?? 0) * 10 } } });
      default:
        return { status: 404, body: { error: "not found" } };
    }
  }
}
