import type { ContractRecord } from "./contractRepo";
import type { Contract } from "./gameClients";
import type { GoneContract } from "./manualTaskDrop";

/** A contract that is not in the copy or past its deadline can no longer be delivered. */
export const goneContract = (game: Contract | undefined, now: Date): GoneContract => {
  if (game === undefined) return "dead";
  if (game.fulfilled) return "fulfilled";
  return Date.parse(game.terms.deadline) > now.getTime() ? "live" : "dead";
};

/**
 * The rows whose contract can still be delivered. The table keeps expired ones and those of an earlier universe, which
 * are neither assigned (meta#473) nor counted as committed money (meta#465).
 */
export const deliverableRows = (rows: ContractRecord[], offered: Contract[], now: Date): ContractRecord[] => {
  const byId = new Map(offered.map((c) => [c.id, c]));
  return rows.filter((row) => goneContract(byId.get(row.contractId), now) === "live");
};
