import { maximumMillis } from "../../JobPolicy.js"

/** Maximum supported difference between two process clocks, in milliseconds. */
export const recoveryMarginMillis = 1_000

/** Apply only to eligibility. Record transitions at the actual observation time. */
export const recoveryCutoff = (now: number): number => now - recoveryMarginMillis

/** Leave room for the recovery wake-up even at the last representable instant. */
export const maximumLeaseExpiry = recoveryCutoff(maximumMillis)
