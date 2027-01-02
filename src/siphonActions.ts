import { afterRefusedExtraction, cooldownWait, inOrbitAt, returnToField, type MiningContext } from "./miningActions";
import type { Outcome } from "./routine";
import { requireTarget, withWait } from "./taskFsm";

/** The one siphon word (meta#515). The flight, the market and the sale are mining's (`miningActions.ts`). */

/** Takes gas until the hold is full: as `extract`, without a survey. */
export async function siphon(ctx: MiningContext): Promise<Outcome> {
  const giant = requireTarget(ctx.task.asteroidWaypoint, "asteroidWaypoint");
  const { task, ship, clients } = ctx;
  if (ship.cargo.units >= ship.cargo.capacity) {
    return { result: { task, event: "siphon_cargo_full", detail: { shipSymbol: task.shipSymbol, units: ship.cargo.units } }, finished: true };
  }
  if (!inOrbitAt(ctx, giant)) return returnToField(ctx, "siphon", giant);
  const cooldown = cooldownWait(ctx, "siphon", "SIPHON_EXTRACT");
  if (cooldown !== null) return { result: cooldown, finished: false };
  let res: Awaited<ReturnType<typeof clients.siphon>>;
  try {
    res = await clients.siphon(task.shipSymbol);
  } catch (err) {
    const next = afterRefusedExtraction(ctx, "siphon", err);
    if (next === null) throw err;
    return { result: next, finished: false };
  }
  const { symbol, units } = res.data.siphon.yield;
  return {
    finished: false,
    result: {
      task: withWait(
        { ...task, tradeSymbol: symbol, cycleUnitsExtracted: task.cycleUnitsExtracted + units },
        new Date(res.data.cooldown.expiration)
      ),
      event: "siphon_extract",
      detail: { shipSymbol: task.shipSymbol, tradeSymbol: symbol, units },
    },
  };
}
