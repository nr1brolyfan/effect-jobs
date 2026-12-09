// The experimental mixed adapter uses the pinned Effect 4.1 SQL client.
// @effect-diagnostics unstableApiUsage:off
import { Effect, Option } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import * as Native from "../PostgreSqlNative.js"
import { PostgreSqlFailure, PostgreSqlInvalidHandle } from "../PostgreSqlTransaction.js"
import type { TransactionQuery } from "../PostgreSqlTransaction.js"

export interface Options extends Native.Options {
  readonly client: Native.Options["client"] & Pick<SqlClient, "unsafe">
}

export const make = (options: Options) => {
  const { client } = options
  // Only for the store's read-only, single-statement claim observations.
  const readClaimObservation: TransactionQuery["query"] = (text, params) =>
    Effect.gen(function* () {
      if (Option.isSome(yield* Effect.serviceOption(client.transactionService))) {
        return yield* new PostgreSqlInvalidHandle({ reason: "active-transaction" })
      }
      return yield* client
        .unsafe<Record<string, unknown>>(text, params)
        .withoutTransform.pipe(
          Effect.mapError(
            () => new PostgreSqlFailure({ commitKnowledge: "NotCommitted" })
          )
        )
    })
  return { ...Native.make(options), readClaimObservation }
}
