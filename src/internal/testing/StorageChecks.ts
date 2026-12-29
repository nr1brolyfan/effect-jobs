import { Duration, Effect, Result, Schema } from "effect"
import * as FailureCode from "../../FailureCode.js"
import * as Job from "../../Job.js"
import * as Lifecycle from "../../JobLifecycle.js"
import * as Policy from "../../JobPolicy.js"
import * as Producer from "../../JobProducer.js"
import * as Queue from "../../JobQueue.js"
import { JobStorage } from "../../JobStorage.js"
import { recoveryMarginMillis } from "../lifecycle/Time.js"

const codes = FailureCode.define({ rejected: "rejected" })
const failed = (check: string) => Effect.die(new Error(`Storage check failed: ${check}`))

export const run = Effect.gen(function* () {
  const { store, operationResponseBudgetMillis } = yield* JobStorage
  const queue = yield* Queue.make("storage-check")
  const job = yield* Job.make({ name: "check.deliver", payload: Schema.String })
  const producer = yield* Producer.make("check.submit").pipe(Producer.withSlot("deliver", job, { queue }))
  const catalog = { queue: queue.name, name: job.name, version: job.version }

  const request = () => ({
    queue: queue.name,
    supportedCatalog: [catalog],
    leaseToken: crypto.randomUUID()
  })

  const policy = yield* Policy.make({
    attemptTimeout: Duration.millis(200),
    leaseDuration: Duration.millis(operationResponseBudgetMillis + 1200)
  })

  const send = (payload: string) =>
    producer.enqueueStandalone({ slot: "deliver", operationId: "one", payload, policy })

  const inserted = yield* send("first")
  const duplicate = yield* send("first")

  if (
    inserted._tag !== "Inserted" ||
    duplicate._tag !== "AlreadyPresent" ||
    inserted.jobId !== duplicate.jobId
  ) {
    return yield* failed("standalone identity")
  }

  const conflict = yield* Effect.result(send("changed"))

  if (!Result.isFailure(conflict) || conflict.failure._tag !== "JobIntegrityConflict") {
    return yield* failed("conflicting projection")
  }

  const unsupported = yield* store.claim({
    ...request(),
    supportedCatalog: [{ ...catalog, version: job.version + 1 }]
  })

  if (unsupported._tag !== "Empty") {
    return yield* failed("catalog version")
  }

  const take = Effect.gen(function* () {
    const input = request()
    const result = yield* store.claim(input)

    if (
      result._tag !== "Claimed" ||
      result.claim.ownership.jobId !== inserted.jobId ||
      result.claim.ownership.leaseToken !== input.leaseToken
    ) {
      return yield* failed("claim identity")
    }

    return result.claim
  })

  const first = yield* take
  const observed = yield* store.reconcileClaim(first.ownership.leaseToken)

  if (
    observed._tag !== "Owned" ||
    !Schema.toEquivalence(Lifecycle.JobOwnership)(observed.claim.ownership, first.ownership) ||
    (yield* store.claim(request()))._tag !== "Empty"
  ) {
    return yield* failed("exclusive claim and original-token read")
  }

  if (
    (yield* store.release(first.ownership, "BeforeExecution"))._tag !== "Applied" ||
    (yield* store.reconcileClaim(first.ownership.leaseToken))._tag !== "NotOwned"
  ) {
    return yield* failed("release")
  }

  const second = yield* take
  const stale = yield* Effect.result(store.release(first.ownership, "BeforeExecution"))

  if (
    !Result.isFailure(stale) ||
    stale.failure._tag !== "JobOwnershipLost" ||
    second.snapshot.finalizedAttempts !== 0 ||
    (yield* store.recoverExpired(queue.name, 1)) !== 0
  ) {
    return yield* failed("stale fence or live lease")
  }

  const recoveryDelay = Duration.millis(policy.leaseDurationMillis + recoveryMarginMillis + 50)
  yield* Effect.sleep(recoveryDelay)

  if (
    (yield* store.recoverExpired("another-queue", 1)) !== 0 ||
    (yield* store.recoverExpired(queue.name, 1)) !== 1 ||
    (yield* store.recoverExpired(queue.name, 1)) !== 0
  ) {
    return yield* failed("queue-scoped expiry")
  }

  const last = yield* take

  if (last.snapshot.stalledCount !== 1 || last.snapshot.finalizedAttempts !== 0) {
    return yield* failed("recovery counters")
  }

  const command = {
    before: last.snapshot,
    ownership: last.ownership,
    // The retry window closed before the first attempt. This command and
    // explicit Dead produce the same snapshot but are different requests.
    finalization: Lifecycle.JobFinalizations.Retry({
      code: codes.rejected,
      retryBefore: 1
    })
  }

  if (
    (yield* store.reconcileFinalization(command))._tag !== "StillOwned" ||
    (yield* store.finalize(command))._tag !== "Applied" ||
    (yield* store.reconcileFinalization(command))._tag !== "Applied"
  ) {
    return yield* failed("finalization evidence")
  }

  const different = yield* store.reconcileFinalization({
    ...command,
    finalization: Lifecycle.JobFinalizations.Dead({ code: codes.rejected })
  })

  if (
    different._tag === "Applied" ||
    different._tag === "StillOwned" ||
    (yield* store.claim(request()))._tag !== "Empty"
  ) {
    return yield* failed("unrelated command or terminal replay")
  }
})
