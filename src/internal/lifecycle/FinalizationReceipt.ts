import { Schema } from "effect"
import { JobFinalization, JobOwnership, JobSnapshot } from "../../JobLifecycle.js"

export const FinalizationRequest = Schema.Struct({
  ownership: JobOwnership,
  before: JobSnapshot,
  finalization: JobFinalization
})
const Receipt = Schema.fromJsonString(FinalizationRequest)

export const encodeFinalizationReceipt = Schema.encodeResult(Receipt)
export const decodeFinalizationReceipt = Schema.decodeUnknownResult(Receipt, {
  onExcessProperty: "error"
})
export const sameFinalizationRequest = Schema.toEquivalence(FinalizationRequest)
