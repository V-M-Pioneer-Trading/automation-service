import type { Contract } from "../gameClients";

/** The stored copy listing each id as still deliverable: what a seeded `accepted` row needs to be assigned (meta#473). */
export const liveContracts = (...ids: string[]): Contract[] =>
  ids.map((id) => ({
    id,
    factionSymbol: "COSMIC",
    type: "PROCUREMENT",
    terms: { deadline: "2099-01-01T00:00:00Z", payment: { onAccepted: 0, onFulfilled: 0 }, deliver: [] },
    accepted: true,
    fulfilled: false,
    expiration: "2099-01-01T00:00:00Z",
    deadlineToAccept: "2099-01-01T00:00:00Z",
  }));
