import type { Clock } from "./clock";
import type { ContractRepo } from "./contractRepo";
import type { GameReads, ShipSnapshot, ShipyardShip } from "./gameClients";
import type { MarketIntelRepo } from "./marketIntelRepo";
import { contextOf, type HeldTargets, type Planner, type ProposedWork, type SystemMap } from "./planner";
import { claimedMarkets } from "./scoutTask";
import { floorCredits } from "./scoring";
import type { ShipTaskRepo } from "./shipTaskRepo";
import { isIdle } from "./shipTaskRepo";

/**
 * The one ship worth buying (meta#518): of every type with a stored price at a yard, the one that pays its price back
 * soonest. Worked out on each read, so it is never older than what it is worked out from. **A read of stores only**: no
 * game call, nothing written. A yard counts where a ship of ours is in its system, since only such a ship can get there.
 * One request costs the copy's ships and balance, navigation-service's system list, for each system the fleet is in its
 * waypoints and stored markets, one stored shipyard read per yard there, and one contracts read while one is accepted.
 */

/** Why there is no proposal. The last four are in the order the checks are made; the one a type got furthest to is told. */
export type ProposalReason = "reset-unknown" | "no-prices" | "reserve-floor" | "nothing-earns" | "payback-too-long" | "payback-after-reset";

const CHECKS = ["reserve-floor", "nothing-earns", "payback-too-long", "payback-after-reset"] as const;

export interface ShipProposal {
  type: string;
  name: string;
  yard: string;
  price: number;
  /** When the price was read from the game; null where navigation-service does not say. */
  priceReadAt: string | null;
  work: ProposedWork;
  creditsPerHour: number;
  paybackHours: number;
  maxPaybackHours: number;
  creditsAfter: number;
  reserveFloor: number;
  /** The game's predicted next reset, before which the price is earned back. */
  nextReset: string;
}

export interface ShipProposalAnswer {
  proposal: ShipProposal | null;
  /** Set exactly when `proposal` is null. */
  reason: ProposalReason | null;
}

export interface ShipProposalDeps {
  clients: GameReads;
  planner: Planner;
  tasks: ShipTaskRepo;
  contracts: ContractRepo;
  marketIntel: MarketIntelRepo;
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
const none = (reason: ProposalReason): ShipProposalAnswer => ({ proposal: null, reason });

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

async function storedOffers(clients: GameReads, systems: ReadonlyMap<string, SystemMap>): Promise<Offer[]> {
  const yards = [...systems].flatMap(([systemSymbol, { waypoints }]) =>
    waypoints.filter((w) => w.traits.some((t) => t.symbol === "SHIPYARD")).map((w) => ({ systemSymbol, yard: w.symbol }))
  );
  const read = await Promise.all(
    yards.map(async ({ systemSymbol, yard }) => {
      const stored = await clients.getStoredShipyard(yard);
      return (stored?.ships ?? []).map((entry): Offer => ({ systemSymbol, yard, readAt: stored?.readAt ?? null, entry }));
    })
  );
  return read.flat().filter((o) => typeof o.entry.type === "string" && o.entry.purchasePrice > 0);
}

export async function readShipProposal(deps: ShipProposalDeps): Promise<ShipProposalAnswer> {
  const { clients, planner, tasks, contracts, marketIntel, clock } = deps;
  const nextReset = deps.nextReset();
  if (nextReset === null) return none("reset-unknown");

  // The other services first, then Postgres, as the evaluation does (meta#533).
  const [fleet, known] = await Promise.all([clients.getShips(), clients.getKnownSystems()]);
  const ours = new Set(fleet.map((s) => s.nav.systemSymbol));
  const needed = known.filter((s) => s.charted && ours.has(s.symbol)).map((s) => s.symbol);
  const maps = await Promise.all(needed.map((s) => planner.loadSystem(s)));
  const systems = new Map(needed.map((s, i) => [s, maps[i]]));
  const offers = await storedOffers(clients, systems);
  if (offers.length === 0) return none("no-prices");

  const [shared, rows, accepted, intel] = await Promise.all([
    planner.loadShared(fleet),
    tasks.listAll(),
    contracts.listAccepted(),
    marketIntel.getAll(),
  ]);
  const now = clock.now();
  const deliverable = await planner.stillDeliverable(accepted, now);
  const contexts = new Map([...systems].map(([symbol, map]) => [symbol, contextOf(symbol, map, shared)]));

  // What the fleet holds: the target of every task, then the place each idle ship would take now.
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
    planner.holdNextTarget({
      ship,
      pin: task?.pinnedKind ?? null,
      context,
      accepted: deliverable,
      marketIntel: intel,
      claimedMarkets: claimedMarkets(rows, ship.symbol, fleet),
      held,
      now,
    });
  }

  const reserveFloor = shared.knobs["credit.reserveFloor"];
  const maxPaybackHours = shared.knobs["ship.maxPaybackHours"];
  let furthest = 0;
  const failed = (check: (typeof CHECKS)[number]): [] => {
    furthest = Math.max(furthest, CHECKS.indexOf(check));
    return [];
  };
  const found = offers.flatMap((offer) => {
    const context = contexts.get(offer.systemSymbol);
    if (context === undefined) return [];
    const price = offer.entry.purchasePrice;
    if (floorCredits(context) - price < reserveFloor) return failed("reserve-floor");
    const work = planner.newShipWork({
      ship: shipOnOffer(offer),
      fleet,
      context: { ...context, credits: context.credits - price },
      accepted: deliverable,
      held,
      now,
    });
    if (work === null) return failed("nothing-earns");
    const paybackHours = price / work.creditsPerHour;
    if (paybackHours >= maxPaybackHours) return failed("payback-too-long");
    if (now.getTime() + paybackHours * HOUR_MS >= nextReset.getTime()) return failed("payback-after-reset");
    return [{ offer, work, paybackHours }];
  });
  found.sort(
    (a, b) =>
      a.paybackHours - b.paybackHours ||
      a.offer.entry.purchasePrice - b.offer.entry.purchasePrice ||
      `${a.offer.yard} ${a.offer.entry.type}`.localeCompare(`${b.offer.yard} ${b.offer.entry.type}`)
  );
  const best = found.at(0);
  if (best === undefined) return none(CHECKS[furthest]);

  const { offer, work, paybackHours } = best;
  const { creditsPerHour, ...shown } = work;
  return {
    reason: null,
    proposal: {
      type: offer.entry.type,
      name: offer.entry.name ?? offer.entry.type,
      yard: offer.yard,
      price: offer.entry.purchasePrice,
      priceReadAt: offer.readAt,
      work: shown,
      creditsPerHour: round(creditsPerHour),
      paybackHours: round(paybackHours),
      maxPaybackHours,
      creditsAfter: shared.credits - offer.entry.purchasePrice,
      reserveFloor,
      nextReset: nextReset.toISOString(),
    },
  };
}
