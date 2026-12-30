import { UpstreamCallError, type ShipSnapshot } from "./gameClients";
import { listsGood } from "./miningSites";
import { isMarketplace, storedRefuelPoints } from "./refuelPoints";
import { fuelAwareRoute, routeOut, toRouteWaypoints } from "./routeCost";
import { rankSellMarkets, type SellBuyer, type SellModel } from "./scoring";
import type { ShipTask } from "./shipTaskRepo";
import { idleTask } from "./shipTaskRepo";
import type {
  TaskContext,
  TickResult,
} from "./taskFsm";
import {
  backToTravel,
  dockIfNeeded,
  fliesStops,
  hasPrices,
  NoWayOutError,
  readMarketHere,
  refuelIfNeeded,
  requireTarget,
  resolveWaitIfElapsed,
  travelTo,
  withPhase,
  withWait,
} from "./taskFsm";

/** What the mining FSM needs beyond the other kinds: the figures the sell ranking uses, read only when it ranks. */
export type MiningContext = TaskContext & { sellModel: (ship: ShipSnapshot) => Promise<SellModel> };

/**
 * TRAVEL_TO_ASTEROID → SURVEY → EXTRACT → TRAVEL_TO_MARKET → SELL → (refuel) → idle
 *
 * The sell leg queries every in-system marketplace and picks the buyer that
 * leaves the cycle the most per hour (meta#393). A survey can yield several goods before cargo fills, so
 * SELL sells whatever the current market buys and then re-shops for a market
 * that takes the rest, until the hold is empty. On completion the cycle's
 * takings become one mining observation and the ship hands itself back to the
 * planner.
 */
export async function advanceMiningTask(ctx: MiningContext): Promise<TickResult | null> {
  const waiting = resolveWaitIfElapsed(ctx, "mining");
  if (waiting !== undefined) return waiting;

  const asteroid = requireTarget(ctx.task.asteroidWaypoint, "asteroidWaypoint");
  switch (ctx.task.phase) {
    case "TRAVEL_TO_ASTEROID":
      return travelToAsteroid(ctx, asteroid);
    case "SURVEY":
      return dispatchSurvey(ctx, asteroid);
    case "EXTRACT":
      return dispatchExtract(ctx, asteroid);
    case "TRAVEL_TO_MARKET":
      return travelToMarket(ctx);
    case "SELL":
      return dispatchSell(ctx);
    default:
      throw new Error(`mining task cannot advance from phase ${ctx.task.phase}`);
  }
}

/**
 * Is there cargo aboard that this task has not disposed of?
 *
 * For mining it is `tradeSymbol`: set when a survey yields, cleared when the
 * hold empties at SELL. Abandoning a target with it set strands the ore — once
 * the task is idled there is no code path back to selling it.
 *
 * Each task kind answers this for itself because each means something different
 * by the same column, and the answer decides whether the scheduler may give up
 * on a target. `scheduler.ts` used to enumerate this file's and
 * `contractTask.ts`'s phase names inline, which is the scheduler reading FSM
 * internals to make a decision the FSMs are the authority on.
 */
export const miningCargoAtStake = (task: ShipTask): boolean => task.tradeSymbol !== null;

/**
 * Survey and extract need orbit (the game refuses extraction from a docked ship), and `travelTo` calls a ship that is
 * already at the field arrived whatever its status. A ship the operator left docked there orbits first (meta#191).
 */
async function travelToAsteroid(ctx: TaskContext, asteroid: string): Promise<TickResult | null> {
  const { task, ship, clients } = ctx;
  if (ship.nav.waypointSymbol === asteroid && ship.nav.status === "DOCKED") {
    await clients.orbit(task.shipSymbol);
    return { task, event: "mining_orbit", detail: { shipSymbol: task.shipSymbol } };
  }
  try {
    return await travelTo(ctx, asteroid, "SURVEY", "mining", { exit: "required" });
  } catch (err) {
    // meta#456: the field cannot be left from here. Ore aboard is sold instead. With the hold emptied by hand there is
    // nothing at stake any more, so the mark of it goes and the next failure counts.
    if (!(err instanceof NoWayOutError) || task.tradeSymbol === null) throw err;
    const next: ShipTask =
      ship.cargo.inventory.length > 0
        ? { ...withPhase(task, "TRAVEL_TO_MARKET"), survey: null, marketWaypoint: null }
        : { ...task, tradeSymbol: null };
    return { task: next, event: "mining_no_way_out", detail: { shipSymbol: task.shipSymbol, asteroidWaypoint: asteroid } };
  }
}

const inOrbitAt = (ctx: TaskContext, asteroid: string): boolean =>
  ctx.ship.nav.waypointSymbol === asteroid && ctx.ship.nav.status === "IN_ORBIT";

/**
 * The operator can dock or fly the ship while the autopilot is off, and the stored phase stays (meta#453). The travel
 * step gets it back into orbit at the field: it orbits, flies or waits, and hands over to SURVEY again.
 */
const returnToField = (ctx: TaskContext, asteroid: string): Promise<TickResult | null> =>
  travelToAsteroid({ ...ctx, task: withPhase(ctx.task, "TRAVEL_TO_ASTEROID") }, asteroid);

const cooldownWait = (ctx: TaskContext, phase: "SURVEY" | "EXTRACT"): TickResult | null => {
  const { task, ship, clock } = ctx;
  const expiration = ship.cooldown.expiration;
  if (expiration === null || new Date(expiration) <= clock.now()) return null;
  return {
    task: withWait(task, new Date(expiration)),
    event: "mining_cooldown_wait",
    detail: { shipSymbol: task.shipSymbol, phase },
  };
};

async function dispatchSurvey(ctx: TaskContext, asteroid: string): Promise<TickResult | null> {
  const { task, clients} = ctx;
  if (!inOrbitAt(ctx, asteroid)) return returnToField(ctx, asteroid);
  const cooldown = cooldownWait(ctx, "SURVEY");
  if (cooldown !== null) return cooldown;
  if (task.survey !== null) {
    return { task: withPhase(task, "EXTRACT"), event: "mining_survey_ready", detail: { shipSymbol: task.shipSymbol } };
  }
  const res = await clients.survey(task.shipSymbol);
  const survey = res.data.surveys.at(0) ?? null; // `.at(0)`, not `[0]`: typed as possibly absent
  return {
    task: withWait({ ...task, survey }, new Date(res.data.cooldown.expiration)),
    event: "mining_survey",
    detail: { shipSymbol: task.shipSymbol, signature: survey?.signature },
  };
}

async function dispatchExtract(ctx: TaskContext, asteroid: string): Promise<TickResult | null> {
  const { task, ship, clients, clock} = ctx;
  if (ship.cargo.units >= ship.cargo.capacity) {
    return {
      task: { ...withPhase(task, "TRAVEL_TO_MARKET"), survey: null },
      event: "mining_cargo_full",
      detail: { shipSymbol: task.shipSymbol, units: ship.cargo.units },
    };
  }
  if (!inOrbitAt(ctx, asteroid)) return returnToField(ctx, asteroid);
  const cooldown = cooldownWait(ctx, "EXTRACT");
  if (cooldown !== null) return cooldown;
  if (task.survey === null || new Date(task.survey.expiration) <= clock.now()) {
    return {
      task: withPhase({ ...task, survey: null }, "SURVEY"),
      event: "mining_survey_expired",
      detail: { shipSymbol: task.shipSymbol },
    };
  }
  let res: Awaited<ReturnType<typeof clients.extractWithSurvey>>;
  try {
    res = await clients.extractWithSurvey(task.shipSymbol, task.survey);
  } catch (err) {
    const next = afterRefusedExtraction(ctx, err);
    if (next === null) throw err;
    return next;
  }
  const { symbol, units } = res.data.extraction.yield;
  return {
    task: withWait(
      { ...task, tradeSymbol: symbol, cycleUnitsExtracted: task.cycleUnitsExtracted + units },
      new Date(res.data.cooldown.expiration)
    ),
    event: "mining_extract",
    detail: { shipSymbol: task.shipSymbol, tradeSymbol: symbol, units },
  };
}

/**
 * What a refused extraction leads to where trying again cannot help, such as a used-up survey with ore aboard, which
 * the retry budget never abandons (meta#532). The game's code does not reach us, so the second refusal in a row
 * decides; null leaves it to that budget. An outage is no refusal.
 */
function afterRefusedExtraction({ task, ship }: TaskContext, err: unknown): TickResult | null {
  if (!(err instanceof UpstreamCallError) || err.kind !== "rejected" || task.failureCount === 0) return null;
  const detail = { shipSymbol: task.shipSymbol };
  if (ship.cargo.inventory.length > 0) {
    return { task: { ...withPhase(task, "TRAVEL_TO_MARKET"), survey: null, marketWaypoint: null }, event: "mining_extract_refused", detail };
  }
  // The hold was emptied by hand: nothing is at stake any more, so the mark of it goes and the next refusals count.
  return task.tradeSymbol === null ? null : { task: { ...task, tradeSymbol: null }, event: "mining_extract_refused", detail };
}

/**
 * The in-system markets that buy `tradeSymbol`, from navigation-service's stored rows (meta#532): a signed-in read of
 * a market no ship is at asks the game, gets no prices and overwrites the scouted ones. `buyers` have a stored price;
 * `listed` only list the good and have no stored price at all, at price 0, so the cheapest flight among them wins.
 */
async function findBuyers(tradeSymbol: string, { ship, clients }: TaskContext) {
  const waypoints = await clients.getSystemWaypoints(ship.nav.systemSymbol);
  const unreadable: UpstreamCallError[] = [];
  const { refuelPoints, rows } = await storedRefuelPoints(clients, waypoints, (err) => unreadable.push(err));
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
  units: number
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
  if (!fliesStops(ship)) return { ...rank(buyers), fuelRateSource: model.fuelRateSource };
  // meta#456: the first group with a buyer wins, in the order written here; `oneFlight` is the rule of meta#393.
  // The ranking inside a group is the same.
  const map = toRouteWaypoints(waypoints, refuelPoints);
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
  const winners = [oneFlightAndOn, stopsAndOn, oneFlight, stops].find((group) => group.length > 0);
  return { ...rank(winners ?? buyers), fuelRateSource: model.fuelRateSource };
}

async function travelToMarket(ctx: MiningContext): Promise<TickResult | null> {
  const { task, ship } = ctx;
  if (task.marketWaypoint !== null) return travelTo(ctx, task.marketWaypoint, "SELL", "mining");

  // A survey can yield more than one resource type before cargo fills, but
  // task.tradeSymbol only ever holds the most recently extracted one. Shop for
  // whatever's actually still in the hold — dispatchSell re-enters here (with
  // marketWaypoint reset) for each distinct good the chosen market doesn't
  // buy, so every stop picks the best market for whatever's left.
  const remaining = ship.cargo.inventory.at(0)?.symbol ?? task.tradeSymbol ?? "";
  const found = await findBuyers(remaining, ctx);
  const { buyers, checked } = found;
  const units = ship.cargo.inventory.find((i) => i.symbol === remaining)?.units ?? 0;
  let ranked = buyers.length > 0 ? await chooseBuyer(ctx, found, buyers, units) : null;
  // No priced buyer in reach: one that lists the good, priced once the ship has docked there.
  if (!ranked?.best && found.listed.length > 0) ranked = await chooseBuyer(ctx, found, found.listed, units);
  if (!ranked?.best) {
    return {
      task,
      event: "mining_no_market_found",
      detail: { shipSymbol: task.shipSymbol, tradeSymbol: remaining, outOfRange: ranked?.outOfRange ?? 0 },
      stalled: true,
    };
  }
  const { waypoint: market, ...numbers } = ranked.best;
  return {
    task: { ...task, marketWaypoint: market },
    event: "mining_market_selected",
    // marketsChecked is what the market_stale anomaly treats as "markets the
    // planner is deciding on" — every marketplace priced, not just the winner.
    detail: {
      shipSymbol: task.shipSymbol,
      market,
      tradeSymbol: remaining,
      units,
      ...numbers,
      fuelRateSource: ranked.fuelRateSource,
      marketsChecked: checked,
    },
  };
}

async function dispatchSell(ctx: TaskContext): Promise<TickResult> {
  const { task, ship, clients, clock} = ctx;
  const docking = await dockIfNeeded(ctx, "mining");
  if (docking !== null) return docking;

  if (ship.cargo.inventory.length > 0) {
    const marketWaypoint = requireTarget(task.marketWaypoint, "marketWaypoint");
    // With the hold empty the cycle completes from anywhere; a sale has to be made at the market (meta#457).
    const elsewhere = await backToTravel(ctx, marketWaypoint, "TRAVEL_TO_MARKET", "mining");
    if (elsewhere !== null) return elsewhere;
    // This market may not buy every good in the hold — find one it does before
    // dispatching a sell, instead of always trying inventory[0] and erroring
    // the moment it's a good this market doesn't carry. The ship is docked
    // here, so a read with prices is a genuine price refresh.
    const market = await readMarketHere(ctx, marketWaypoint);
    // Docked and still no prices: nothing can be judged, and picking again would choose this market again (meta#532).
    // The ship waits and reads again later.
    if (!hasPrices(market)) {
      return {
        task,
        event: "mining_no_market_found",
        detail: { shipSymbol: task.shipSymbol, market: marketWaypoint, tradeSymbol: ship.cargo.inventory[0].symbol, outOfRange: 0 },
        stalled: true,
      };
    }
    const observations = { marketsRefreshed: [marketWaypoint] };
    const sellable = ship.cargo.inventory.find((i) => market.tradeGoods?.some((g) => g.symbol === i.symbol));
    if (sellable === undefined) {
      // Nothing left in the hold sells here — send the ship back to shop for a
      // market that buys whatever remains, rather than looping forever on a
      // sell this market will never accept.
      return {
        task: { ...withPhase(task, "TRAVEL_TO_MARKET"), marketWaypoint: null },
        event: "mining_market_reselect",
        detail: {
          shipSymbol: task.shipSymbol,
          market: marketWaypoint,
          reason: "market doesn't buy any remaining cargo good",
          remaining: ship.cargo.inventory.map((i) => i.symbol),
        },
        observations,
      };
    }
    const res = await clients.sell(task.shipSymbol, sellable.symbol, sellable.units);
    const totalPrice = res.data.transaction.totalPrice;
    return {
      // Revenue accumulates across every sell in the cycle, including the extra
      // market stops a multi-good hold requires — the cycle's worth is all of it.
      task: { ...task, cycleRevenue: task.cycleRevenue + totalPrice },
      event: "mining_sell",
      detail: {
        shipSymbol: task.shipSymbol,
        tradeSymbol: sellable.symbol,
        units: sellable.units,
        totalPrice,
        asteroidWaypoint: task.asteroidWaypoint,
      },
      observations,
    };
  }

  const refuel = await refuelIfNeeded(ctx, "mining");
  if (refuel !== null) return refuel;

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
  return {
    // Handing the ship back idle is what sends the next target through the
    // planner instead of looping back to whatever field this cycle finished.
    task: idleTask(task),
    event: "mining_cycle_complete",
    detail: { shipSymbol: task.shipSymbol, ...summary },
    ...(cycleHours > 0 ? { observations: { miningCycle: summary } } : {}),
    // A hold emptied by hand is no finished cycle.
    ...(task.cycleRevenue > 0 ? { finished: true } : {}),
  };
}

/**
 * The opening task for a ship the planner has sent to an asteroid field.
 *
 * Written here rather than in the scheduler, beside the FSM that reads it and
 * the predicate that interprets it: `asteroidWaypoint` means "the field to
 * mine" only to this module, and a scheduler that fills it in is the author of
 * a meaning it does not own.
 *
 * Built on `idleTask`, which is what resets the cycle tallies — carrying a
 * previous cycle's revenue into a new one corrupts the observation written at
 * its end.
 */
export const startMiningTask = (task: ShipTask, asteroidWaypoint: string): ShipTask => ({
  ...idleTask(task),
  asteroidWaypoint,
});
