import { Effect, Schema } from "effect"
import { InvalidJobInput, JobIntegrityConflict } from "../../JobContract.js"
import type { PreparedJob } from "../../JobContract.js"
import { JobName, JobVersion } from "../../JobIdentity.js"
import { childOperation } from "../../internal/flow/Plan.js"
import { withJoinedTransaction } from "../../internal/JobTransaction.js"
import type { JobsTransaction } from "../../JobTransaction.js"
import type { Tables } from "../PostgreSqlSchema.js"
import type {
  ApplicationAdapter,
  PostgreSqlError,
  TransactionQuery
} from "../PostgreSqlTransaction.js"
import { relations } from "./FlowSchema.js"
import { routeKey } from "./MixedRouting.js"
import { insertOrCompare } from "./Producer.js"

type RootBinding = typeof RootBinding.Type
const RootBinding = Schema.Struct({
  name: JobName,
  version: JobVersion,
  join: Schema.Literals(["allSettled", "allSucceeded"])
})
const decodeBinding = Schema.decodeUnknownEffect(RootBinding, {
  onExcessProperty: "error"
})

/** Experimental production port. Use the same adapter/configuration as the flow-aware worker. */
export const make = (
  adapter: ApplicationAdapter,
  mapping: Tables,
  budget: number,
  layout?: "mixed"
) => {
  const { jobs, payloads, roots } = relations(mapping)
  const bind = <A, E, R>(
    query: TransactionQuery,
    binding: RootBinding | undefined,
    body: (
      transaction: JobsTransaction<PostgreSqlError | InvalidJobInput>
    ) => Effect.Effect<A, E, R>
  ) =>
    Effect.gen(function* () {
      // Capture the declared mode before running the callback or starting any Schema services.
      const root =
        binding === undefined
          ? undefined
          : yield* decodeBinding(binding).pipe(
              Effect.mapError(() => new InvalidJobInput({ field: "catalog" }))
            )
      return yield* withJoinedTransaction(
        (prepared: PreparedJob) =>
          Effect.gen(function* () {
            if (prepared.producer.operation === childOperation) {
              return yield* new InvalidJobInput({ field: "producer" })
            }
            if (
              root !== undefined &&
              (prepared.catalog.name !== root.name ||
                prepared.catalog.version !== root.version)
            ) {
              return yield* new InvalidJobInput({ field: "catalog" })
            }
            const result = yield* insertOrCompare(
              query,
              jobs,
              payloads,
              prepared,
              budget,
              layout === "mixed"
                ? routeKey({
                    _tag: root === undefined ? "Standalone" : "Root",
                    catalog: prepared.catalog
                  })
                : undefined
            )
            if (result._tag === "Inserted") {
              if (root !== undefined) {
                yield* query.query(
                  `INSERT INTO ${roots} (parent_job_id,join_policy,phase) VALUES ($1,$2,'FanOut')`,
                  [result.jobId, root.join]
                )
              }
              return result
            }
            const [existing] = yield* query.query(
              `SELECT join_policy FROM ${roots} WHERE parent_job_id=$1`,
              [result.jobId]
            )
            if (
              root === undefined
                ? existing !== undefined
                : existing?.join_policy !== root.join
            ) {
              // The global producer tuple did not agree on the execution contract. An
              // outer catch must not let other domain writes commit after this conflict.
              yield* query.query("SELECT 1/0").pipe(Effect.ignore)
              return yield* new JobIntegrityConflict()
            }
            return result
          }),
        body
      )
    })

  const joinTransaction = <A, E, R>(
    handle: unknown,
    binding: RootBinding | undefined,
    body: (
      transaction: JobsTransaction<PostgreSqlError | InvalidJobInput>
    ) => Effect.Effect<A, E, R>
  ) =>
    adapter.validate(handle).pipe(Effect.flatMap((query) => bind(query, binding, body)))

  const withTransaction = <A, E, R>(
    binding: RootBinding | undefined,
    body: (
      transaction: JobsTransaction<PostgreSqlError | InvalidJobInput>
    ) => Effect.Effect<A, E, R>
  ) =>
    adapter.withTransaction((handle) =>
      adapter.ambient === undefined
        ? joinTransaction(handle, binding, body)
        : adapter.ambient.pipe(Effect.flatMap((query) => bind(query, binding, body)))
    )

  return { joinTransaction, withTransaction }
}
