import type * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type { StorageError } from "./Errors.js"
import { Count, type NextCursor, type Status } from "./Model.js"

export type CleanupOptions = typeof CleanupOptions.Type
export const CleanupOptions = Schema.Struct({
  /** Maximum number of terminal roots to inspect in this transaction. */
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 })),
  after: Count.pipe(Schema.optionalKey)
})

export interface CleanupReport {
  /** Each root includes all its children and events. */
  readonly removed: number
  readonly retained: number
  /** Resume this sweep here. Start again from zero to revisit skipped or retained rows. */
  readonly next: NextCursor
}

/**
 * Application-owned retention integration. Called under the root and child
 * locks after their storage retention windows have elapsed. Use the same
 * Drizzle database for domain receipts. No external I/O or nested transaction.
 */
export type Cleanup = (candidate: {
  readonly root: Status
  readonly children: ReadonlyArray<string>
  readonly observedAt: number
}) => Effect.Effect<"release" | "retain", StorageError>
