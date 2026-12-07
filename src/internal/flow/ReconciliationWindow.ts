import { maximumMillis } from "../../JobPolicy.js"

/** Preserve evidence across the worker's bounded write/read/retry protocol.
 * Use the writer's budget, not the cleanup process's configuration. */
export const reconcileUntil = (now: number, responseBudgetMillis: number) =>
  now + Math.min(maximumMillis - now, 3 * responseBudgetMillis)
