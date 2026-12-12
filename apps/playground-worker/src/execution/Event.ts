import * as Definitions from "../scenarios/Definitions.js"
import * as NativeTransaction from "../persistence/NativeTransaction.js"
import * as Repairs from "../persistence/commands/RepairPersistence.js"
import * as RepairTransactions from "../persistence/authority/PostgreSqlRepairTransactions.js"
import { Operators as OperatorService } from "@effect-jobs/playground-contracts/Operators"
import * as Operators from "../persistence/commands/OperatorPersistence.js"
import * as OperatorTransactions from "../persistence/authority/PostgreSqlOperatorTransactions.js"
// @effect-diagnostics unstableApiUsage:off
import * as Reactivity from "effect/reactivity/Reactivity"
import { JobWorker } from "effect-jobs/JobWorker"
import { CommandPersistence } from "../persistence/commands/Transactions.js"
import { Duration, Effect, Layer, Redacted, Schema } from "effect"
import * as Pg from "@effect/sql-pg/PgClient"
import { SqlClient } from "effect/sql/SqlClient"
import * as Native from "effect-jobs/PostgreSqlNative"
import * as Jobs from "effect-jobs/PostgreSqlJobs"
import { JobOperators } from "effect-jobs/JobOperators"
import { JobEnqueue } from "effect-jobs/JobEnqueue"
import {
  JobsRead,
  SandboxAuthority,
  PlaygroundError
} from "@effect-jobs/playground-contracts/Services"
import * as Mode from "../persistence/authority/PrivateMode.js"
import * as Authority from "../persistence/authority/PostgreSqlAuthority.js"
import * as Commands from "../persistence/commands/Persistence.js"
import * as Executor from "./Executor.js"
import { DocumentKeys } from "../scenarios/PrivateDocument.js"
import * as Read from "../server/read/PostgreSqlRead.js"
import * as ReadDatabase from "../server/read/NativeReadDatabase.js"
import * as Cursor from "../server/read/CursorCodec.js"
import * as Guarded from "../server/commands/GuardedScenarios.js"
import * as Application from "../server/Services.js"

export interface Config {
  readonly localPrivate?: boolean
  readonly connectionString: string
  readonly schema: string
  // Fresh task-owned configuration retained for the lifetime of synthetic jobs.
  readonly encryptionKey: string
  readonly fingerprintKey: string
  readonly cursorKey: string
}
export const mapping = (schema: string) => ({
  schema,
  jobsTable: "jobs",
  sandboxesTable: "sandboxes",
  associationsTable: "associations"
})
const bytes = (hex: string) =>
  Schema.decodeUnknownEffect(
    Schema.String.pipe(Schema.check(Schema.isPattern(/^[0-9a-f]{64}$/)))
  )(hex).pipe(
    Effect.mapError(() => new PlaygroundError({ code: "unavailable" })),
    Effect.map((value) =>
      Uint8Array.from(value.match(/../g)!, (byte) => Number.parseInt(byte, 16))
    )
  )
const keys = (config: Config) =>
  Effect.gen(function* () {
    const encryptionBytes = yield* bytes(config.encryptionKey)
    const encryption = yield* Effect.tryPromise({
      try: () =>
        crypto.subtle.importKey("raw", encryptionBytes, "AES-GCM", false, [
          "encrypt",
          "decrypt"
        ]),
      catch: () => new PlaygroundError({ code: "unavailable" })
    })
    const fingerprintBytes = yield* bytes(config.fingerprintKey)
    const fingerprint = yield* Effect.tryPromise({
      try: () =>
        crypto.subtle.importKey(
          "raw",
          fingerprintBytes,
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["sign", "verify"]
        ),
      catch: () => new PlaygroundError({ code: "unavailable" })
    })
    const cursorBytes = yield* bytes(config.cursorKey)
    const cursor = yield* Effect.tryPromise({
      try: () =>
        crypto.subtle.importKey(
          "raw",
          cursorBytes,
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["sign", "verify"]
        ),
      catch: () => new PlaygroundError({ code: "unavailable" })
    })
    return { encryption, fingerprint, cursor }
  })

// UPVE-2838: use the PgClient transport for the playground's interrupted SQL
// and WebSocket hibernation contract. Select once, before any transaction.
// One native client/jobs per serialized event. Scope closes before return.
export const run = <A, E>(
  config: Config,
  kick: Effect.Effect<void>,
  operation: Effect.Effect<
    A,
    E,
    | Application.Application
    | SqlClient
    | Jobs.PostgreSqlJobs
    | DocumentKeys
    | CommandPersistence
    | JobWorker
    | JobOperators
    | Repairs.SyntheticRepairs
    | JobsRead
    | Definitions.Definitions
  >,
  definitions: Definitions.Setup
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const client = yield* Pg.make({
        url: Redacted.make(config.connectionString),
        minConnections: 0,
        maxConnections: 2,
        prepare: false,
        connectTimeout: "2 seconds",
        acquireTimeout: "2 seconds",
        idleTimeout: "1 second",
        startupParameters: {
          statement_timeout: "2000",
          lock_timeout: "1000",
          idle_in_transaction_session_timeout: "5000"
        }
      })
      const jobsContext = yield* Layer.build(
        Jobs.layerNoDeps({
          schema: config.schema,
          operationResponseBudget: Duration.millis(500)
        }).pipe(
          Layer.provide(Native.layer({ client, operationTimeout: Duration.millis(2000) }))
        )
      )
      const jobs = yield* Effect.provide(Jobs.PostgreSqlJobs, jobsContext)
      yield* jobs.ready
      const stable = yield* keys(config)
      const authority = (yield* Authority.make(config.schema, client).pipe(
        Effect.provideService(SqlClient, client),
        Effect.provideService(Definitions.Definitions, definitions),
        Effect.provideService(JobEnqueue, jobs.producer),
        Effect.provideService(DocumentKeys, stable)
      )).authority
      const activeAuthority = Layer.succeed(SandboxAuthority, {
        ...authority,
        describe: (access) => authority.describe(access).pipe(Effect.tap(() => kick))
      })
      const commands = Commands.layerNoDeps.pipe(
        Layer.provide(Authority.transactionsLayerNoDeps(config.schema)),
        Layer.provide(Layer.succeed(JobEnqueue, jobs.producer))
      )
      const worker = Executor.workerLayerNoDeps(config.schema).pipe(
        Layer.provide(Layer.succeed(Jobs.PostgreSqlJobs, jobs))
      )
      const read = Read.layerNoDeps(mapping(config.schema)).pipe(
        Layer.provide(ReadDatabase.layerNoDeps),
        Layer.provide(Cursor.layer(stable.cursor))
      )
      const guarded = Guarded.layerNoDeps.pipe(
        Layer.provide(Layer.mergeAll(activeAuthority, commands))
      )
      const operators = Layer.effect(
        OperatorService,
        Operators.make.pipe(
          Effect.map((service) => ({
            ...service,
            execute: (access, command) =>
              service
                .execute(access, command)
                .pipe(
                  Effect.tap((result) =>
                    result._tag === "Committed" ? kick : Effect.void
                  )
                ),
            receipt: (access, request) =>
              service
                .receipt(access, request)
                .pipe(
                  Effect.tap((result) =>
                    result._tag === "Committed" ? kick : Effect.void
                  )
                )
          }))
        )
      ).pipe(Layer.provide(OperatorTransactions.layerNoDeps(config.schema)))
      const repairs = Repairs.layerNoDeps.pipe(
        Layer.provide(RepairTransactions.layerNoDeps(config.schema))
      )
      const syntheticRepairs = Repairs.syntheticLayerNoDeps.pipe(
        Layer.provide(RepairTransactions.syntheticLayerNoDeps(config.schema))
      )
      const app = Application.layerNoDeps.pipe(
        Layer.provide(Layer.mergeAll(activeAuthority, read, guarded, operators, repairs))
      )
      return yield* operation.pipe(
        Effect.provide(
          Layer.mergeAll(app, worker, commands, syntheticRepairs, read).pipe(
            Layer.provide(Layer.succeed(Definitions.Definitions, definitions))
          )
        ),
        Effect.provideService(Definitions.Definitions, definitions),
        Effect.provideService(SqlClient, client),
        Effect.provideService(Pg.PgClient, client),
        Effect.provide(jobsContext),
        Effect.provideService(DocumentKeys, stable)
      )
    })
  ).pipe(
    NativeTransaction.withStatements,
    Effect.provideService(Mode.LocalPrivate, config.localPrivate === true),
    Effect.provide(Reactivity.layer)
  )
