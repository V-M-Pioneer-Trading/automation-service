import { UpstreamCallError, type ShipSnapshot } from "./gameClients";
import { listsGood } from "./miningSites";
import { batchUnits, tradeVolumeOf } from "./tradeBatch";
import { isMarketplace, storedRefuelPoints } from "./refuelPoints";
import type { Outcome, Place } from "./routine";
import { exitInReach, fuelAwareRoute, routeOut, straightRoute, toRouteWaypoints } from "./routeCost";
import { rankSellMarkets, type SellBuyer, type SellModel } from "./scoring";
import type { ShipTask, TaskPhase } from "./shipTaskRepo";
import type { EventPrefix, TaskContext, TickResult } from "./taskFsm";
import {
  backToTravel,
  dockIfNeeded,
  fliesStops,
  hasPrices,
  isAt,
  NoWayOutError,
  readMarketHere,
  refuelIfNeeded,
  requireTarget,
  travelTo,
  tripOf,
  withPhase,
  withWait,
} from "./taskFsm";

/**
 * The words of the mining routine (meta#448): its places and its actions, for the interpreter in `routine.ts`. Every
 * one of them needs the task's field.
 */

/**
 * The kinds that gather at one waypoint, fill the hold and sell it (meta#515), and the phases their words hand over to.
 * The waypoint, mined or siphoned, is the task's `asteroidWaypoint`.
 */
export const GATHERING = {
  mining: { travel: "TRAVEL_TO_ASTEROID", work: "SURVEY", market: "TRAVEL_TO_MARKET" },
  siphon: { travel: "SIPHON_TRAVEL", work: "SIPHON_EXTRACT", market: "SIPHON_TRAVEL_TO_MARKET" },
} as const;
export type Gathering = keyof typeof GATHERING;

/** What the mining words need beyond the other kinds: the figures the sell ranking uses, read only when it ranks. */
export type MiningContext = TaskContext & { sellModel: (ship: ShipSnapshot) => Promise<SellModel> };

const stay = (result: TickResult): Outcome => ({ result, finished: false });
const done = (result: TickResult): Outcome => ({ result, finished: true });

const fieldOf = (ctx: TaskContext): string => requireTarget(ctx.task.asteroidWaypoint, "asteroidWaypoint");

/**
 * The flight to the field. Survey and extract need orbit (the game refuses extraction from a docked ship), and
 * `travelTo` calls a ship that is already at the field arrived whatever its status. A ship the operator left docked
 * there orbits first (meta#191).
 */
async function toField(ctx: TaskContext, kind: Gathering, asteroid: string, arrivedPhase: TaskPhase): Promise<TickResult | null> {
  const { task, ship, clients } = ctx;
  if (ship.nav.waypointSymbol === asteroid && ship.nav.status === "DOCKED") {
    await clients.orbit(task.shipSymbol);
    return { task, event: `${kind}_orbit`, detail: { shipSymbol: task.shipSymbol } };
  }
  try {
    return await travelTo(ctx, asteroid, arrivedPhase, kind, { exit: "required" });
  } catch (err) {
    // meta#456: the field cannot be left from here. Ore aboard is sold instead. With the hold emptied by hand there is
    // nothing at stake any more, so the mark of it goes and the next failure counts.
    if (!(err instanceof NoWayOutError) || task.tradeSymbol === null) throw err;
    const next: ShipTask =
      ship.cargo.inventory.length > 0
        ? { ...withPhase(task, GATHERING[kind].market), survey: null, marketWaypoint: null }
        : { ...task, tradeSymbol: null };
    return { task: next, event: `${kind}_no_way_out`, detail: { shipSymbol: task.shipSymbol, asteroidWaypoint: asteroid } };
  }
}

export function assignedField(ctx: MiningContext, kind: Gathering): Place {
  const asteroid = fieldOf(ctx);
  // Docked at the field it has still to orbit (`toField`).
  const there = isAt(ctx.ship, asteroid) && ctx.ship.nav.status !== "DOCKED";
  return { waypoint: asteroid, there, leg: (arrivedPhase) => toField(ctx, kind, asteroid, arrivedPhase) };
}

/** The sell market of the task, or, while it has none, a tick that picks one. */
export function bestMarket(ctx: MiningContext, kind: Gathering): Place {
  fieldOf(ctx);
  const { marketWaypoint } = ctx.task;
  if (marketWaypoint !== null) return { waypoint: marketWaypoint };
  // A survey can yield more than one resource type before cargo fills, but
  // task.tradeSymbol only ever holds the most recently extracted one. Shop for
  // whatever's actually still in the hold — the sale re-enters here (with
  // marketWaypoint reset) for each distinct good the chosen market doesn't
  // buy, so every stop picks the best market for whatever's left.
  const remaining = ctx.ship.cargo.inventory.at(0)?.symbol ?? ctx.task.tradeSymbol ?? "";
  return { waypoint: null, leg: () => selectMarket(ctx, [remaining], kind) };
}

export const inOrbitAt = (ctx: TaskContext, asteroid: string): boolean =>
  ctx.ship.nav.waypointSymbol === asteroid && ctx.ship.nav.status === "IN_ORBIT";

/**
 * The operator can dock or fly the ship while the autopilot is off, and the stored phase stays (meta#453). The travel
 * step gets it back into orbit at the field: it orbits, flies or waits, and hands over to SURVEY again.
 */
export const returnToField = async (ctx: TaskContext, kind: Gathering, asteroid: string): Promise<Outcome> => {
  const { travel, work } = GATHERING[kind];
  const result = await toField({ ...ctx, task: withPhase(ctx.task, travel) }, kind, asteroid, work);
  return result === null ? null : stay(result);
};

export const cooldownWait = (ctx: TaskContext, kind: Gathering, phase: TaskPhase): TickResult | null => {
  const { task, ship, clock } = ctx;
  const expiration = ship.cooldown.expiration;
  if (expiration === null || new Date(expiration) <= clock.now()) return null;
  return {
    task: withWait(task, new Date(expiration)),
    event: `${kind}_cooldown_wait`,
    detail: { shipSymbol: task.shipSymbol, phase },
  };
};

export async function survey(ctx: MiningContext): Promise<Outcome> {
  const asteroid = fieldOf(ctx);
  const { task, clients } = ctx;
  if (!inOrbitAt(ctx, asteroid)) return returnToField(ctx, "mining", asteroid);
  const cooldown = cooldownWait(ctx, "mining", "SURVEY");
  if (cooldown !== null) return stay(cooldown);
  if (task.survey !== null) {
    return done({ task, event: "mining_survey_ready", detail: { shipSymbol: task.shipSymbol } });
  }
  const res = await clients.survey(task.shipSymbol);
  const taken = res.data.surveys.at(0) ?? null; // `.at(0)`, not `[0]`: typed as possibly absent
  return stay({
    task: withWait({ ...task, survey: taken }, new Date(res.data.cooldown.expiration)),
    event: "mining_survey",
    detail: { shipSymbol: task.shipSymbol, signature: taken?.signature },
  });
}

/** Finished with the hold full or the survey gone: the routine's switch then tells the two apart. */
export async function extract(ctx: MiningContext): Promise<Outcome> {
  const asteroid = fieldOf(ctx);
  const { task, ship, clients, clock } = ctx;
  if (ship.cargo.units >= ship.cargo.capacity) {
    return done({
      task: { ...task, survey: null },
      event: "mining_cargo_full",
      detail: { shipSymbol: task.shipSymbol, units: ship.cargo.units },
    });
  }
  if (!inOrbitAt(ctx, asteroid)) return returnToField(ctx, "mining", asteroid);
  const cooldown = cooldownWait(ctx, "mining", "EXTRACT");
  if (cooldown !== null) return stay(cooldown);
  if (task.survey === null || new Date(task.survey.expiration) <= clock.now()) {
    return done({ task: { ...task, survey: null }, event: "mining_survey_expired", detail: { shipSymbol: task.shipSymbol } });
  }
  let res: Awaited<ReturnType<typeof clients.extractWithSurvey>>;
  try {
    res = await clients.extractWithSurvey(task.shipSymbol, task.survey);
  } catch (err) {
    const next = afterRefusedExtraction(ctx, "mining", err);
    if (next === null) throw err;
    return stay(next);
  }
  const { symbol, units } = res.data.extraction.yield;
  return stay({
    task: withWait(
      { ...task, tradeSymbol: symbol, cycleUnitsExtracted: task.cycleUnitsExtracted + units },
      new Date(res.data.cooldown.expiration)
    ),
    event: "mining_extract",
    detail: { shipSymbol: task.shipSymbol, tradeSymbol: symbol, units },
  });
}

/**
 * What a refused extraction leads to where trying again cannot help, such as a used-up survey with ore aboard, which
 * the retry budget never abandons (meta#532). The game's code does not reach us, so the second refusal in a row
 * decides; null leaves it to that budget. An outage is no refusal.
 */
export function afterRefusedExtraction({ task, ship }: TaskContext, kind: Gathering, err: unknown): TickResult | null {
  if (!(err instanceof UpstreamCallError) || err.kind !== "rejected" || task.failureCount === 0) return null;
  const detail = { shipSymbol: task.shipSymbol };
  if (ship.cargo.inventory.length > 0) {
    return { task: { ...withPhase(task, GATHERING[kind].market), survey: null, marketWaypoint: null }, event: `${kind}_extract_refused`, detail };
  }
  // The hold was emptied by hand: nothing is at stake any more, so the mark of it goes and the next refusals count.
  return task.tradeSymbol === null ? null : { task: { ...task, tradeSymbol: null }, event: `${kind}_extract_refused`, detail };
}

/**
 * The in-system markets that buy `tradeSymbol`, from market-service's stored rows (meta#532): a signed-in read of
 * a market no ship is at asks the game, gets no prices and overwrites the scouted ones. `buyers` have a stored price;
 * `listed` only list the good and have no stored price at all, at price 0, so the cheapest flight among them wins.
 */
async function findBuyers(tradeSymbol: string, { ship, clients }: TaskContext) {
  const waypoints = await clients.getSystemWaypoints(ship.nav.systemSymbol);
  const unreadable: UpstreamCallError[] = [];
  const { refuelPoints, rows } = await storedRefuelPoints(clients, ship.nav.systemSymbol, waypoints, (err) => unreadable.push(err));
  const buyers: SellBuyer[] = [];
  const listed: SellBuyer[] = [];
  const checked: string[] = [];
  for (const w of waypoints.filter(isMarketplace)) {
    checked.push(w.symbol);
    const market = rows.get(w.symbol);
    if (market === undefined) continue;
    const good = market.tradeGoods?.find((g) => g.symbol === tradeSymbol);
    if (good !== undefined) buyers.push({ waypoint: w.symbol, x: w.x, y: w.y, unitPrice: good.sellPrice });
    else if (!hasPrices(market) && listsGood(market, tradeSymbol)) listed.push({ waypoint: w.symbol, x: w.x, y: w.y, unitPrice: 0 });
  }
  // An outage is not a stall: with no buyer known and a row unread, the tick fails and is retried.
  if (buyers.length === 0 && listed.length === 0 && unreadable.length > 0) throw unreadable[0];
  return { waypoints, buyers, listed, checked, refuelPoints };
}

/** The buyer for the units held of one good, and the numbers it won with. The model is read only here. */
async function chooseBuyer(
  ctx: MiningContext,
  { waypoints, refuelPoints }: Awaited<ReturnType<typeof findBuyers>>,
  buyers: SellBuyer[],
  units: number,
  exit: string | undefined
) {
  const { task, ship, clock } = ctx;
  const from = waypoints.find((w) => w.symbol === ship.nav.waypointSymbol);
  if (from === undefined) throw new Error(`waypoint ${ship.nav.waypointSymbol} is not in its system's waypoint list`);
  const model = await ctx.sellModel(ship);
  const elapsedHours =
    task.cycleStartedAt === null ? 0 : (clock.now().getTime() - task.cycleStartedAt.getTime()) / 3_600_000;
  const rank = (group: SellBuyer[]) =>
    rankSellMarkets({
      from: { waypoint: from.symbol, x: from.x, y: from.y },
      buyers: group,
      units,
      fuel: ship.fuel,
      cycleRevenue: task.cycleRevenue,
      elapsedHours,
      model,
    });
  const map = toRouteWaypoints(waypoints, refuelPoints);
  if (!fliesStops(ship)) {
    // meta#452: with `exit`, only a buyer this flight mode can fly on from, to `exit`.
    const flyable =
      exit === undefined
        ? buyers
        : buyers.filter((b) => tripOf(ship)(map, from.symbol, [b.waypoint, exit], ship.fuel.current, ship.fuel.capacity) !== null);
    // meta#545: a mining ship takes a buyer it can go on from before any other, where one is in reach.
    if (exit === undefined && ship.fuel.capacity !== 0) {
      const onward = rank(
        buyers.filter((b) => {
          const leg = straightRoute(ship.nav.flightMode, map, from.symbol, b.waypoint, ship.fuel.current, ship.fuel.capacity);
          return leg !== null && exitInReach(map, b.waypoint, leg.fuelLeft, ship.nav.flightMode);
        })
      );
      if (onward.best !== null) return { ...onward, fuelRateSource: model.fuelRateSource };
    }
    return { ...rank(flyable), fuelRateSource: model.fuelRateSource };
  }
  // meta#456: the first group with a buyer wins, in the order written here; `oneFlight` is the rule of meta#393.
  // The ranking inside a group is the same.
  const oneFlightAndOn: SellBuyer[] = [];
  const stopsAndOn: SellBuyer[] = [];
  const oneFlight: SellBuyer[] = [];
  const stops: SellBuyer[] = [];
  for (const buyer of buyers) {
    const inOneFlight = rank([buyer]).best !== null;
    const out = routeOut(map, from.symbol, buyer.waypoint, ship.fuel.current, ship.fuel.capacity);
    if (typeof out !== "string") {
      if (inOneFlight && out.route.hops.length <= 1) oneFlightAndOn.push(buyer);
      else stopsAndOn.push({ ...buyer, plannedDistance: out.route.distance });
    } else if (inOneFlight) {
      oneFlight.push(buyer);
    } else {
      const route = fuelAwareRoute(map, from.symbol, buyer.waypoint, ship.fuel.current, ship.fuel.capacity);
      if (route !== null) stops.push({ ...buyer, plannedDistance: route.distance });
    }
  }
  // meta#452: with `exit` a buyer without a way out is none at all.
  const groups = exit === undefined ? [oneFlightAndOn, stopsAndOn, oneFlight, stops] : [oneFlightAndOn, stopsAndOn];
  const winners = groups.find((group) => group.length > 0);
  return { ...rank(winners ?? (exit === undefined ? buyers : [])), fuelRateSource: model.fuelRateSource };
}

/**
 * Picks the sell market for the first of `goods` that has a buyer in reach: a mining ship shops for one good at a time,
 * a contract ship for any of those it has to lose (meta#452). Stalled when none has one; the detail names the last.
 * With `exit` (a contract ship) only a buyer the ship can leave again counts.
 */
export async function selectMarket(ctx: MiningContext, goods: string[], kind: EventPrefix, exit?: string): Promise<TickResult> {
  const { task, ship } = ctx;
  let tradeSymbol = "";
  let outOfRange = 0;
  for (tradeSymbol of goods) {
    const found = await findBuyers(tradeSymbol, ctx);
    const { buyers, checked } = found;
    const units = ship.cargo.inventory.find((i) => i.symbol === tradeSymbol)?.units ?? 0;
    let ranked = buyers.length > 0 ? await chooseBuyer(ctx, found, buyers, units, exit) : null;
    // No priced buyer in reach: one that lists the good, priced once the ship has docked there.
    if (!ranked?.best && found.listed.length > 0) ranked = await chooseBuyer(ctx, found, found.listed, units, exit);
    if (!ranked?.best) {
      outOfRange = ranked?.outOfRange ?? 0;
      continue;
    }
    const { waypoint: market, ...numbers } = ranked.best;
    return {
      task: { ...task, marketWaypoint: market },
      event: `${kind}_market_selected`,
      // marketsChecked is what the market_stale anomaly treats as "markets the
      // planner is deciding on" — every marketplace priced, not just the winner.
      detail: {
        shipSymbol: task.shipSymbol,
        market,
        tradeSymbol,
        units,
        ...numbers,
        fuelRateSource: ranked.fuelRateSource,
        marketsChecked: checked,
      },
    };
  }
  return {
    task,
    event: `${kind}_no_market_found`,
    detail: { shipSymbol: task.shipSymbol, tradeSymbol, outOfRange },
    stalled: true,
  };
}

/**
 * The sale of one of `goods` at the task's market: all of it aboard, at most the trade volume at once (meta#472), so the
 * rest follows on later ticks. A sale stays on the step; a market that buys none
 * of them finishes it with the choice cleared, so the routine picks again. `travelPhase` flies back to the market.
 */
export async function sellGoods(
  ctx: TaskContext,
  kind: EventPrefix,
  goods: ShipSnapshot["cargo"]["inventory"],
  travelPhase: TaskPhase
): Promise<Outcome> {
  const { task, clients } = ctx;
  const marketWaypoint = requireTarget(task.marketWaypoint, "marketWaypoint");
  // With nothing to sell the step ends from anywhere; a sale has to be made at the market (meta#457).
  const elsewhere = await backToTravel(ctx, marketWaypoint, travelPhase, kind);
  if (elsewhere !== null) return stay(elsewhere);
  // This market may not buy every good in the hold — find one it does before
  // dispatching a sell, instead of always trying inventory[0] and erroring
  // the moment it's a good this market doesn't carry. The ship is docked
  // here, so a read with prices is a genuine price refresh.
  const market = await readMarketHere(ctx, marketWaypoint);
  // Docked and still no prices: nothing can be judged, and picking again would choose this market again (meta#532).
  // The ship waits and reads again later.
  if (!hasPrices(market)) {
    return stay({
      task,
      event: `${kind}_no_market_found`,
      detail: { shipSymbol: task.shipSymbol, market: marketWaypoint, tradeSymbol: goods[0].symbol, outOfRange: 0 },
      stalled: true,
    });
  }
  const observations = { marketsRefreshed: [marketWaypoint] };
  const sellable = goods.find((i) => market.tradeGoods?.some((g) => g.symbol === i.symbol));
  if (sellable === undefined) {
    // Nothing left in the hold sells here — send the ship back to shop for a
    // market that buys whatever remains, rather than looping forever on a
    // sell this market will never accept.
    return done({
      task: { ...task, marketWaypoint: null },
      event: `${kind}_market_reselect`,
      detail: {
        shipSymbol: task.shipSymbol,
        market: marketWaypoint,
        reason: "market doesn't buy any remaining cargo good",
        remaining: goods.map((i) => i.symbol),
      },
      observations,
    });
  }
  const units = batchUnits(sellable.units, tradeVolumeOf(market, sellable.symbol));
  const price = market.tradeGoods?.find((g) => g.symbol === sellable.symbol)?.sellPrice ?? null;
  const res = await clients.sell(task.shipSymbol, sellable.symbol, units, { price, more: false });
  const totalPrice = res.data.transaction.totalPrice;
  return stay({
    // Revenue accumulates across every sell in the cycle, including the extra
    // market stops a multi-good hold requires — the cycle's worth is all of it.
    task: { ...task, cycleRevenue: task.cycleRevenue + totalPrice },
    event: `${kind}_sell`,
    detail: {
      shipSymbol: task.shipSymbol,
      tradeSymbol: sellable.symbol,
      units,
      totalPrice,
      ...(task.asteroidWaypoint === null ? {} : { asteroidWaypoint: task.asteroidWaypoint }),
    },
    observations,
  });
}

/**
 * Sells one good a tick. With the hold empty it tops up, then ends the cycle. A sale stays on the step: the routine's
 * switch is passed only where nothing was sent to the game.
 */
export async function sellHold(ctx: MiningContext, kind: Gathering): Promise<Outcome> {
  fieldOf(ctx);
  const { task, ship, clock } = ctx;
  const docking = await dockIfNeeded(ctx, kind);
  if (docking !== null) return stay(docking);

  if (ship.cargo.inventory.length > 0) return sellGoods(ctx, kind, ship.cargo.inventory, GATHERING[kind].market);

  const refuel = await refuelIfNeeded(ctx, kind);
  if (refuel !== null) return stay(refuel);

  // Cycle complete. Everything tallied along the way becomes one observation,
  // which is how the planner finds out what this field is actually worth.
  const cycleHours =
    task.cycleStartedAt !== null ? (clock.now().getTime() - task.cycleStartedAt.getTime()) / 3_600_000 : 0;
  const summary = {
    asteroidWaypoint: requireTarget(task.asteroidWaypoint, "asteroidWaypoint"),
    revenue: task.cycleRevenue,
    cycleHours,
    travelDistance: task.cycleTravelDistance,
    unitsExtracted: task.cycleUnitsExtracted,
  };
  // The routine ends here, and the idle task it leaves sends the next target through the planner instead of looping
  // back to whatever field this cycle finished.
  return {
    finished: true,
    // A hold emptied by hand is no finished cycle.
    ...(task.cycleRevenue > 0 ? {} : { uncounted: true }),
    result: {
      task,
      event: `${kind}_cycle_complete`,
      detail: { shipSymbol: task.shipSymbol, ...summary },
      ...(cycleHours > 0 ? { observations: { miningCycle: { ...summary, workKind: kind } } } : {}),
    },
  };
}
