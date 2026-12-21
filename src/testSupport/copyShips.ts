/**
 * @file The stored copy's ship reads, for stub servers (meta#198).
 *
 * The fleet tick reads the copy's ship list (`GET /copy/ships`) once per tick and walks every ship in it; the pin route
 * still asks for one ship (`GET /copy/ships/<symbol>`). A stub answers both from the one fixture it already keeps:
 * `isCopyShipRead` matches either request for that ship, `copyShipBody` shapes the answer (a list of the one ship, or
 * the ship).
 */

export const isCopyShipRead = (method: string | undefined, url: string | undefined, symbol: string): boolean =>
  method === "GET" && (url === "/copy/ships" || url === `/copy/ships/${symbol}`);

export const copyShipBody = <T>(url: string | undefined, ship: T): T | T[] => (url === "/copy/ships" ? [ship] : ship);
