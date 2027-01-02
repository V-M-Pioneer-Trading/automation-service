import type { Clock } from "./clock";
import type { ContractRepo } from "./contractRepo";
import { logFailure } from "./failureDetail";
import { UpstreamCallError, type GameReads, type ShipSnapshot, type ShipyardShip } from "./gameClients";
import { contextOf, type HeldTargets, type Planner, type ProposedWork, type SystemMap } from "./planner";
import { floorCredits } from "./scoring";
import type { ShipTaskRepo } from "./shipTaskRepo";
import { isIdle } from "./shipTaskRepo";
import { systemOf } from "./yardRead";

/**
 * The one ship worth buying (meta#518): of every type with a stored price at a yard, the one that pays its price back
 * soonest. Worked out on each read, so it is never older than what it is worked out from. **A read of stores only**: no
 * game call, nothing written. A yard counts where a ship of ours is in its system, since only such a ship can get there.
 * One request costs the copy's ships and balance, navigation-service's system list, for each system the fleet is in its
 * waypoints and stored markets, one stored shipyard read per yard there, and one contracts read while one is accepted.
 */

/** Why there is no proposal. Of a type that would earn, the rules are the floor, the payback and the reset, in this order. */
export type ProposalReason =
  | "reset-unknown"
  | "stores-unreadable"
  | "no-yard"
  | "no-prices"
  | "no-free-work"
  | "reserve-floor"
  | "payback-too-long"
  | "reset-too-near";

export interface ShipProposal {
  shipType: string;
  name: string;
  yard: string;
  price: number;
  /** When the price was read from the game; null where navigation-service does not say. */
  priceReadAt: string | null;
  work: ProposedWork;
  creditsPerHour: number;
  paybackHours: number;
  maxPaybackHours: number;
  credits: number;
  creditsAfter: number;
  reserveFloor: number;
  /** The game's predicted next reset, before which the price is earned back. */
  resetAt: string;
}

/** The type that would pay back soonest and the rule it fails (`reason`). */
export interface NearestShip {
  shipType: string;
  yard: string;
  price: number;
  paybackHours: number;
}

export interface ShipProposalAnswer {
  proposal: ShipProposal | null;
  /** Set exactly when `proposal` is null. */
  reason: ProposalReason | null;
  /** Set with `reserve-floor`, `payback-too-long` and `reset-too-near`. */
  nearest: NearestShip | null;
}

export interface ShipProposalDeps {
  clients: GameReads;
  planner: Planner;
  tasks: ShipTaskRepo;
  contracts: ContractRepo;
  clock: Clock;
  /** The game's predicted next reset; null while unknown. */
  nextReset: () => Date | null;
}

interface Offer {
  systemSymbol: string;
  yard: string;
  readAt: string | null;
  entry: ShipyardShip;
}

const HOUR_MS = 3_600_000;
const round = (value: number): number => Math.round(value * 100) / 100;
const none = (reason: ProposalReason, nearest: NearestShip | null = null): ShipProposalAnswer => ({ proposal: null, reason, nearest });

/** The ship the yard would deliver: at the yard, full tank, empty hold. No mounts listed is no mounts. */
function shipOnOffer({ systemSymbol, yard, entry }: Offer): ShipSnapshot {
  const tank = entry.frame?.fuelCapacity ?? 0;
  const hold = (entry.modules ?? []).filter((m) => m.symbol.startsWith("MODULE_CARGO_HOLD")).reduce((sum, m) => sum + (m.capacity ?? 0), 0);
  return {
    symbol: "NEW-SHIP",
    nav: {
      systemSymbol,
      waypointSymbol: yard,
      status: "DOCKED",
      flightMode: "CRUISE",
      route: { origin: { symbol: yard }, destination: { symbol: yard }, departureTime: "", arrival: "" },
    },
    cooldown: { expiration: null },
    fuel: { current: tank, capacity: tank },
    cargo: { units: 0, capacity: hold, inventory: [] },
    engine: entry.engine,
    mounts: entry.mounts ?? [],
  };
}

/** The offers of every yard in `systems`; null where there is no yard to ask. */
async function storedOffers(clients: GameReads, systems: ReadonlyMap<string, SystemMap>): Promise<Offer[] | null> {
  const yards = [...systems].flatMap(([systemSymbol, { waypoints }]) =>
    waypoints.filter((w) => w.traits.some((t) => t.symbol === "SHIPYARD")).map((w) => ({ systemSymbol, yard: w.symbol }))
  );
  if (yards.length === 0) return null;
  const read = await Promise.all(
    yards.map(async ({ systemSymbol, yard }) => {
      const stored = await clients.getStoredShipyard(yard);
      return (stored?.ships ?? []).map((entry): Offer => ({ systemSymbol, yard, readAt: stored?.readAt ?? null, entry }));
    })
  );
  return read.flat().filter((o) => typeof o.entry.type === "string" && o.entry.purchasePrice > 0);
}

/** One type at one yard with a price just read there: what a ship order is judged by (shipOrder.ts). */
export interface FreshOffer {
  yard: string;
  entry: ShipyardShip;
}

/** A store that does not answer is an answer of its own, never "nothing to buy". With `only`, no other type or yard is judged. */
export async function readShipProposal(deps: ShipProposalDeps, only?: FreshOffer): Promise<ShipProposalAnswer> {
  try {
    return await proposalFrom(deps, only);
  } catch (err) {
    if (!(err instanceof UpstreamCallError)) throw err;
    logFailure("ship_proposal_read_error", err);
    return none("stores-unreadable");
  }
}

async function proposalFrom(deps: ShipProposalDeps, only?: FreshOffer): Promise<ShipProposalAnswer> {
  const { clients, planner, tasks, contracts, clock } = deps;
  const nextReset = deps.nextReset();
  if (nextReset === null) return none("reset-unknown");

  // The other services first, then Postgres, as the evaluation does (meta#533).
  const [fleet, known] = await Promise.all([clients.getShips(), clients.getKnownSystems()]);
  const ours = new Set(fleet.map((s) => s.nav.systemSymbol));
  const needed = known.filter((s) => s.charted && ours.has(s.symbol)).map((s) => s.symbol);
  const maps = await Promise.all(needed.map((s) => planner.loadSystem(s)));
  const systems = new Map(needed.map((s, i) => [s, maps[i]]));
  const offers =
    only === undefined ? await storedOffers(clients, systems) : [{ systemSymbol: systemOf(only.yard), yard: only.yard, readAt: null, entry: only.entry }];
  if (offers === null) return none("no-yard");
  if (offers.length === 0) return none("no-prices");

  const [shared, rows, accepted] = await Promise.all([planner.loadShared(fleet), tasks.listAll(), contracts.listAccepted()]);
  const now = clock.now();
  const deliverable = await planner.deliverable(accepted, now);
  const contexts = new Map([...systems].map(([symbol, map]) => [symbol, contextOf(symbol, map, shared)]));

  // What the fleet holds: the target of every task, then the place each idle ship would earn at now.
  const held: HeldTargets = { fields: new Set(), contracts: new Set() };
  const taskOf = new Map(rows.map((t) => [t.shipSymbol, t]));
  const flown = fleet.filter((s) => taskOf.get(s.symbol)?.manual !== true);
  for (const ship of flown) {
    const task = taskOf.get(ship.symbol);
    if (task === undefined || isIdle(task)) continue;
    if (task.taskKind === "mining" && task.asteroidWaypoint !== null) held.fields.add(task.asteroidWaypoint);
    if (task.contractId !== null) held.contracts.add(task.contractId);
  }
  for (const ship of flown) {
    const task = taskOf.get(ship.symbol);
    const context = contexts.get(ship.nav.systemSymbol);
    if (context === undefined || (task !== undefined && !isIdle(task))) continue;
    planner.holdNextTarget({ ship, pin: task?.pinnedKind ?? null, context, accepted: deliverable, held, now });
  }

  const reserveFloor = shared.knobs["credit.reserveFloor"];
  const maxPaybackHours = shared.knobs["ship.maxPaybackHours"];
  /** Every type that would earn, with the rule it fails. One that earns nothing is none of them. */
  const earning = offers.flatMap((offer) => {
    const context = contexts.get(offer.systemSymbol);
    if (context === undefined) return [];
    const price = offer.entry.purchasePrice;
    const ship = shipOnOffer(offer);
    const workWith = (credits: number, accepted = deliverable) => planner.newShipWork({ ship, fleet, context: { ...context, credits }, accepted, held, now });
    const affordable = floorCredits(context) - price >= reserveFloor ? workWith(context.credits - price) : null;
    // With money no object, so that a type the floor refuses still has its payback. Money no object picks a contract
    // it could not carry: where that one is worth nothing, the type is judged without contracts.
    const work =
      affordable ?? workWith(Number.POSITIVE_INFINITY) ?? (floorCredits(context) - price >= reserveFloor ? null : workWith(Number.POSITIVE_INFINITY, []));
    if (work === null) return [];
    const paybackHours = price / work.creditsPerHour;
    let failed: ProposalReason | null = null;
    if (affordable === null) failed = "reserve-floor";
    else if (paybackHours >= maxPaybackHours) failed = "payback-too-long";
    else if (now.getTime() + paybackHours * HOUR_MS >= nextReset.getTime()) failed = "reset-too-near";
    return [{ offer, work, paybackHours, failed }];
  });
  earning.sort(
    (a, b) =>
      a.paybackHours - b.paybackHours ||
      a.offer.entry.purchasePrice - b.offer.entry.purchasePrice ||
      `${a.offer.yard} ${a.offer.entry.type}`.localeCompare(`${b.offer.yard} ${b.offer.entry.type}`)
  );
  const best = earning.find((e) => e.failed === null);
  if (best === undefined) {
    const nearest = earning.at(0);
    if (nearest?.failed == null) return none("no-free-work");
    const { offer, paybackHours } = nearest;
    return none(nearest.failed, { shipType: offer.entry.type, yard: offer.yard, price: offer.entry.purchasePrice, paybackHours: round(paybackHours) });
  }

  const { offer, work, paybackHours } = best;
  const { creditsPerHour, ...shown } = work;
  return {
    reason: null,
    nearest: null,
    proposal: {
      shipType: offer.entry.type,
      name: offer.entry.name ?? offer.entry.type,
      yard: offer.yard,
      price: offer.entry.purchasePrice,
      priceReadAt: offer.readAt,
      work: shown,
      creditsPerHour: round(creditsPerHour),
      paybackHours: round(paybackHours),
      maxPaybackHours,
      credits: shared.credits,
      creditsAfter: shared.credits - offer.entry.purchasePrice,
      reserveFloor,
      resetAt: nextReset.toISOString(),
    },
  };
}
