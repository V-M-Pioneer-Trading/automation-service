/**
 * @file When the stored copy can be trusted to show what a game call did (meta#193, meta#606).
 */

import { HAND_ACCEPT_TIMEOUT_MS } from "./gameClients";

/** agent-service waits up to 30 s on the gateway (the request it retries or queues), on top of our own wait. */
const GATEWAY_SLACK_MS = 30_000;
/**
 * `lastReconciledAt` is the SETTLE time of agent-service's reconcile, taken after its walks (ships, then contracts: about
 * 9 s on a clean pass and about 30 s more per 1,100 contracts), so a row may have been read up to a whole walk before
 * it. 70 s is a walk of about 2,000 contracts, plus 10 s for clock skew between the two services.
 */
const COPY_WALK_BUDGET_MS = 70_000;

/** 135 s in all. Known limit: a call still executing past it, and then settling in the game, can be sent twice. */
export const RECONCILE_SETTLE_MS = HAND_ACCEPT_TIMEOUT_MS + GATEWAY_SLACK_MS + COPY_WALK_BUDGET_MS;

/** True until a reconcile settled later than `sentAt` plus the settle time: the copy may not show the call's effect yet. */
export const isUnreconciled = (sentAt: Date, lastReconciledAt: string | null): boolean =>
  lastReconciledAt === null || !(Date.parse(lastReconciledAt) > sentAt.getTime() + RECONCILE_SETTLE_MS);
