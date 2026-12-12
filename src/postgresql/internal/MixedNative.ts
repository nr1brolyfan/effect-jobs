// The experimental mixed adapter uses the pinned Effect 4.1 SQL client.
// @effect-diagnostics unstableApiUsage:off
import { Effect, Exit, Option, Tracer } from "effect"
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

      const statement = client.unsafe<Record<string, unknown>>(text, params)
      const host = yield* Tracer.Tracer
      let statementStarted = false

      const tracer = Tracer.make({
        context: host.context,
        span(options) {
          const span = host.span(options)

          // Effect SQL 4.1 opens this client span before running the statement
          // transformer or borrowing a connection. Forward any later host spans.
          if (statementStarted || options.kind !== "client") {
            return span
          }

          statementStarted = true

          return {
            _tag: span._tag,
            name: span.name,
            get spanId() {
              return span.spanId
            },
            get traceId() {
              return span.traceId
            },
            parent: span.parent,
            annotations: span.annotations,
            get attributes() {
              return span.attributes
            },
            get links() {
              return span.links
            },
            sampled: span.sampled,
            kind: span.kind,
            get status() {
              return span.status
            },
            end: (time) => span.end(time, Exit.void),
            attribute: (key, value) => span.attribute(key, value),
            event: (name, time, attributes) => span.event(name, time, attributes),
            addLinks: (links) => span.addLinks(links)
          }
        }
      })

      return yield* statement.withoutTransform.pipe(
        Effect.withTracer(tracer),
        Effect.mapError(() => new PostgreSqlFailure({ commitKnowledge: "NotCommitted" }))
      )
    })

  return { ...Native.make(options), readClaimObservation }
}
