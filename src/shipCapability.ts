import type { ShipSnapshot } from "./gameClients";
import type { TaskKind } from "./shipTaskRepo";

/** A kind of work the stored ship cannot do (meta#320), and why, in the words the pin refusal uses. */
export interface UnableKind {
  kind: TaskKind;
  reason: string;
}

/** The kinds a ship is listed as unable to do: those the operator can pin. Construction is a project, never pinned. */
const KINDS: TaskKind[] = ["mining", "contract", "scout"];

/**
 * Whether a stored ship can do a kind of work (meta#320). Pure: it reads the ship copy it is given, never the game.
 * Only positive evidence refuses: a ship whose `mounts` are absent or null is unknown and counts as capable, `[]`
 * is a ship with no mount at all (a probe) and does not.
 *
 * Mining needs a laser and a surveyor because the mining task always surveys first (miningTask.ts). Scout is never
 * refused: a ship that cannot move is not in the copy's reach of this rule, and a probe is what scouting is for.
 *
 * Returns the whole reason phrase (shown to the operator as is), or null when the ship can do the kind.
 */
export function cannotDo(ship: ShipSnapshot, kind: TaskKind): string | null {
  switch (kind) {
    case "mining": {
      const mounts = ship.mounts;
      if (mounts === undefined || mounts === null) return null;
      if (!mounts.some((m) => m.symbol.startsWith("MOUNT_MINING_LASER"))) return "cannot mine: no mining mount";
      if (!mounts.some((m) => m.symbol.startsWith("MOUNT_SURVEYOR"))) return "cannot mine: no surveyor mount";
      return null;
    }
    // meta#515. Only a mount that is there counts: unknown mounts cannot, unlike mining.
    case "siphon":
      return ship.mounts?.some((m) => m.symbol.startsWith("MOUNT_GAS_SIPHON")) === true ? null : "cannot siphon: no gas siphon";
    case "contract":
      return ship.cargo.capacity === 0 ? "cannot do contracts: no cargo hold" : null;
    case "construction":
      return ship.cargo.capacity === 0 ? "cannot work on construction: no cargo hold" : null;
    case "trade":
      return ship.cargo.capacity === 0 ? "cannot trade: no cargo hold" : null;
    case "scout":
      return null;
  }
}

export const unableOf = (ship: ShipSnapshot): UnableKind[] =>
  KINDS.flatMap((kind) => {
    const reason = cannotDo(ship, kind);
    return reason === null ? [] : [{ kind, reason }];
  });
