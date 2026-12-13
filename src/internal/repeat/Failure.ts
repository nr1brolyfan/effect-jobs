import { Cause } from "effect"
import type { JobRepeatError } from "../../JobRepeat.js"

/** A query failure can be followed by an unacknowledged rollback. Inspect
 * every reason: a defect or interruption always escapes the retry path. */
export const repeatFailure = (cause: Cause.Cause<JobRepeatError>) => {
  let error: JobRepeatError | undefined

  for (const reason of cause.reasons) {
    if (!Cause.isFailReason(reason)) {
      return undefined
    }

    if (!error || reason.error.commitKnowledge === "Unknown") {
      error = reason.error
    }
  }

  return error
}
