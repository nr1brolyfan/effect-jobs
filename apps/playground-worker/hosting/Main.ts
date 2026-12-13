import { SQL } from "bun"
import { Effect, Exit, Schema } from "effect"
import { migrations } from "../src/persistence/MigrationRegistry.js"
import { serve } from "./Server.js"

const schema = "effect_jobs_demo"
const url = Schema.String.pipe(Schema.check(Schema.isPattern(/^postgres(?:ql)?:\/\/\S+$/u)))
const key = Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-f0-9]{64}$/u)))

const environment = Schema.Struct({
  DEMO_DATABASE_URL: url,
  DEMO_ENCRYPTION_KEY: key,
  DEMO_FINGERPRINT_KEY: key,
  DEMO_CURSOR_KEY: key
})

// One-shot setup only. CREATE SCHEMA refuses an existing installation.
const initialize = (connection: string) =>
  Effect.acquireUseRelease(
    Effect.sync(() => new SQL(connection)),
    (sql) =>
      Effect.tryPromise(() =>
        sql.begin(async (tx) => {
          await tx.unsafe(`CREATE SCHEMA "${schema}"`)

          for (const migration of migrations(schema)) {
            await tx.unsafe(migration.sql).simple()
          }
        })
      ),
    (sql) => Effect.promise(() => sql.close())
  )

const stop = Effect.callback<void>((resume) => {
  const finish = () => resume(Effect.void)
  process.once("SIGINT", finish)
  process.once("SIGTERM", finish)

  return Effect.sync(() => {
    process.off("SIGINT", finish)
    process.off("SIGTERM", finish)
  })
})

const main = Effect.gen(function* () {
  const action = process.argv[2]

  if (process.argv.length !== 3 || (action !== "init" && action !== "serve")) {
    return yield* Effect.die("Expected init or serve")
  }

  if (action === "init") {
    const connection = yield* Schema.decodeUnknownEffect(url)(process.env.DEMO_DATABASE_URL)
    yield* initialize(connection)

    return
  }

  const env = yield* Schema.decodeUnknownEffect(environment)(process.env)

  if (new Set([env.DEMO_ENCRYPTION_KEY, env.DEMO_FINGERPRINT_KEY, env.DEMO_CURSOR_KEY]).size !== 3) {
    return yield* Effect.die("Distinct keys required")
  }

  const server = yield* serve({
    schema,
    connectionString: env.DEMO_DATABASE_URL,
    encryptionKey: env.DEMO_ENCRYPTION_KEY,
    fingerprintKey: env.DEMO_FINGERPRINT_KEY,
    cursorKey: env.DEMO_CURSOR_KEY
  })

  yield* Effect.logInfo({ event: "demo.listening", port: server.port })
  yield* stop
})

if (Exit.isFailure(await Effect.runPromiseExit(Effect.scoped(main)))) {
  console.error("Public demo failed. Check command, database, keys, assets and listener.")
  process.exitCode = 1
}
