import { Result, Schema } from "effect"
import * as Lifecycle from "../../JobLifecycle.js"
import * as Store from "../../JobStore.js"
import { EpochMillis } from "../../JobPolicy.js"
import { sameFinalizationRequest } from "./FinalizationReceipt.js"

/** A matching row is only a candidate. Receipt-owning stores must still verify the command and any result bytes. */
export const inspectTransition = (
  request: Store.FinalizationRequest,
  observed: unknown,
  dbNow: number
) =>
  Result.gen(function* () {
    const before = yield* Lifecycle.validateSnapshot(request.before)
    const originalOwnership = yield* Lifecycle.ownershipOf(before)
    if (
      !Schema.is(Lifecycle.JobOwnership)(request.ownership) ||
      !Schema.is(Lifecycle.JobFinalization)(request.finalization) ||
      !Schema.is(EpochMillis)(dbNow) ||
      !Schema.toEquivalence(Lifecycle.JobOwnership)(originalOwnership, request.ownership)
    ) {
      return yield* Result.fail(
        new Lifecycle.JobLifecycleError({ reason: "invalid-command" })
      )
    }
    if (observed === null) {
      return Store.FinalizationReconciliation.OwnershipLost()
    }
    const row = yield* Lifecycle.validateSnapshot(observed)
    const expected = Lifecycle.finalize(
      before,
      request.ownership,
      request.finalization,
      row.updatedAt
    )
    if (
      Result.isSuccess(expected) &&
      Schema.toEquivalence(Lifecycle.JobSnapshot)(row, expected.success)
    ) {
      return "MatchingSnapshot" as const
    }
    return Lifecycle.isOwned(row, request.ownership, dbNow) &&
      Schema.toEquivalence(Lifecycle.JobSnapshot)(row, before)
      ? Store.FinalizationReconciliation.StillOwned()
      : Store.FinalizationReconciliation.OwnershipLost()
  })

/** Both Dead and Retry can yield Dead. Retry bounds and samples can also
 * collapse to the same schedule. Neither command can be inferred from a row. */
export const withoutReceipt = (request: Store.FinalizationRequest) =>
  request.finalization._tag === "Retry" || request.finalization._tag === "Dead"
    ? Store.FinalizationReconciliation.Unknown()
    : Store.FinalizationReconciliation.Applied()

export const inspectFinalization = (
  request: Store.FinalizationRequest,
  observed: unknown,
  dbNow: number,
  receipt?: Store.FinalizationRequest
): Result.Result<Store.FinalizationReconciliation, Lifecycle.JobLifecycleError> =>
  Result.map(inspectTransition(request, observed, dbNow), (status) => {
    if (status !== "MatchingSnapshot") {
      return status
    }
    if (receipt === undefined) {
      return withoutReceipt(request)
    }
    return sameFinalizationRequest(receipt, request)
      ? Store.FinalizationReconciliation.Applied()
      : Store.FinalizationReconciliation.OwnershipLost()
  })

/** One original-token storage read; absence is evidence only for that claim. */
export const inspectClaim = (
  leaseToken: string,
  observed: Store.ClaimedJob | null,
  dbNow: number,
  operationResponseBudgetMillis: number
): Result.Result<Store.ClaimReconciliation, Lifecycle.JobLifecycleError> =>
  Result.gen(function* () {
    if (
      !Schema.is(Lifecycle.LeaseToken)(leaseToken) ||
      !Schema.is(EpochMillis)(dbNow) ||
      !Schema.is(EpochMillis)(operationResponseBudgetMillis)
    ) {
      return yield* Result.fail(
        new Lifecycle.JobLifecycleError({ reason: "invalid-command" })
      )
    }
    if (observed === null) {
      return Store.ClaimReconciliation.NotOwned()
    }
    const row = yield* Lifecycle.validateSnapshot(observed.snapshot)
    const ownership = yield* Lifecycle.ownershipOf(row)
    if (
      !Schema.is(Lifecycle.JobOwnership)(observed.ownership) ||
      !Schema.toEquivalence(Lifecycle.JobOwnership)(ownership, observed.ownership)
    ) {
      return yield* Result.fail(
        new Lifecycle.JobLifecycleError({ reason: "invalid-command" })
      )
    }
    if (ownership.leaseToken !== leaseToken) {
      return Store.ClaimReconciliation.NotOwned()
    }
    return Lifecycle.usableLease(row, dbNow, operationResponseBudgetMillis)
      ? Store.ClaimReconciliation.Owned({ claim: observed })
      : Store.ClaimReconciliation.InsufficientLease({ ownership })
  })
