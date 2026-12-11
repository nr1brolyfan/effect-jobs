import { Result, Schema } from "effect"
import * as Lifecycle from "../../JobLifecycle.js"
import * as Store from "../../JobStore.js"
import { EpochMillis } from "../../JobPolicy.js"

/** Read reconciliation is evidence of the exact original command, never permission to replay a handler. */
export const inspectFinalization = (
  request: Store.FinalizationRequest,
  observed: unknown,
  dbNow: number
): Result.Result<Store.FinalizationReconciliation, Lifecycle.JobLifecycleError> =>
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
      return Store.FinalizationReconciliation.Applied()
    }
    return Lifecycle.isOwned(row, request.ownership, dbNow) &&
      Schema.toEquivalence(Lifecycle.JobSnapshot)(row, before)
      ? Store.FinalizationReconciliation.StillOwned()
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
