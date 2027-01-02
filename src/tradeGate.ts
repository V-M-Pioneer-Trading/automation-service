/**
 * @file The one place a purchase or a sale is sent from (meta#606). The routines' words call `purchase` and `sell` on
 * the clients the scheduler hands them, and those are these: note first, then the call.
 */

import type { Pool } from "pg";
import type { Clock } from "./clock";
import type { GameClients, ShipSnapshot, TradeQuote } from "./gameClients";
import type { ShipTask } from "./shipTaskRepo";
import { clearTradeNote, heldOf, isSurelyRefused, writeTradeNote, type TradeAction } from "./tradeNote";

/** The step's trade was not sent after all: nothing is saved or counted. */
export class StoodDown extends Error {}

/** What one step's trade came to, for the scheduler. */
export interface TradeOutcome {
  /** The note could not be written, so nothing was sent. */
  unwritten: boolean;
  /** A success came back: the note is marked so with the task's save. */
  answered: boolean;
}

export interface NotedStep {
  pool: Pool;
  clock: Clock;
  task: ShipTask;
  ship: ShipSnapshot;
  /** Asked between the note and the call; true sends nothing. */
  stoodDown: () => Promise<boolean>;
}

/** `clients` whose `purchase`, `sell` and `supplyConstruction` write the trade's note before they send. */
export function notedTrades(clients: GameClients, step: NotedStep, outcome: TradeOutcome): GameClients {
  const { pool, clock, task, ship } = step;
  const trade = async <T>(action: TradeAction, shipSymbol: string, good: string, units: number, quote: TradeQuote | undefined, send: () => Promise<T>): Promise<T> => {
    outcome.unwritten = true;
    const written = await writeTradeNote(pool, shipSymbol, {
      action,
      good,
      units,
      waypoint: ship.nav.waypointSymbol,
      heldBefore: heldOf(ship, good),
      price: quote?.price ?? null,
      contractId: task.contractId,
      cycleId: task.cycleId,
      more: quote?.more ?? false,
      sentAt: clock.now().toISOString(),
    });
    // A note is open already, which the gate does not let happen: nothing is sent.
    if (!written) throw new StoodDown();
    outcome.unwritten = false;
    if (await step.stoodDown()) {
      await clearTradeNote(pool, shipSymbol);
      throw new StoodDown();
    }
    try {
      const answer = await send();
      outcome.answered = true;
      return answer;
    } catch (err) {
      if (isSurelyRefused(err)) await clearTradeNote(pool, shipSymbol);
      throw err;
    }
  };
  const noted: Pick<GameClients, "purchase" | "sell" | "supplyConstruction"> = {
    supplyConstruction: (shipSymbol, waypoint, good, units) =>
      trade("supply", shipSymbol, good, units, undefined, () => clients.supplyConstruction(shipSymbol, waypoint, good, units)),
    purchase: (shipSymbol, good, units, quote) =>
      trade("buy", shipSymbol, good, units, quote, () => clients.purchase(shipSymbol, good, units)),
    sell: (shipSymbol, good, units, quote) => trade("sell", shipSymbol, good, units, quote, () => clients.sell(shipSymbol, good, units)),
  };
  // A proxy, not a spread: the test adapter of this seam answers by name.
  return new Proxy(clients, {
    get: (target, prop, receiver) =>
      prop === "purchase" || prop === "sell" || prop === "supplyConstruction" ? noted[prop] : (Reflect.get(target, prop, receiver) as unknown),
  });
}
