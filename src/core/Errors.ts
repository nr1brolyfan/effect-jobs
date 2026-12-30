import * as Data from "effect/Data"

/** Configuration and input diagnostics never include the supplied value. */
export class Invalid extends Data.TaggedError("Invalid")<{ readonly field: string }> {}

export class Conflict extends Data.TaggedError("Conflict")<{
  readonly reason: "key" | "state" | "revision"
}> {}

export class NotFound extends Data.TaggedError("NotFound")<{}> {}

export class LeaseLost extends Data.TaggedError("LeaseLost")<{}> {}

export class TransactionRequired extends Data.TaggedError("TransactionRequired")<{
  readonly reason: "missing" | "active" | "ended" | "rollback-only" | "outermost"
}> {}

/** A failed acknowledgement never authorizes replay. Inspect the run or business receipt first. */
export class StorageError extends Data.TaggedError("StorageError")<{
  readonly operation: "read" | "write" | "transaction" | "decode" | "wakeup"
  readonly outcome: "Unknown" | "NotCommitted"
  readonly reason:
    | "Connection"
    | "Deadlock"
    | "Serialization"
    | "LockTimeout"
    | "StatementTimeout"
    | "Constraint"
    | "Authentication"
    | "Authorization"
    | "InvalidData"
    | "Other"
}> {}

/** Classifies the underlying failure. A transient failure can still have an unknown commit outcome. */
export const isTransientError = (error: unknown): boolean =>
  error instanceof StorageError &&
  (error.reason === "Connection" ||
    error.reason === "Deadlock" ||
    error.reason === "Serialization" ||
    error.reason === "LockTimeout" ||
    error.reason === "StatementTimeout")

/** A run can terminate without yielding a value of its domain error schema. */
export class RunFailed extends Data.TaggedError("RunFailed")<{
  readonly id: string
  readonly reason:
    | "Defected"
    | "Expired"
    | "Cancelled"
    | "Attempts"
    | "Recovery"
    | "Children"
    | "InvalidData"
    | "Timeout"
}> {}

export type AccessError = NotFound | StorageError | TransactionRequired
export type ChangeError = AccessError | Conflict | Invalid
export type SubmitError = StorageError | TransactionRequired | Conflict | Invalid
export type ExecutionError = LeaseLost | StorageError | TransactionRequired
