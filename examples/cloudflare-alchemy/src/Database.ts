import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Boolean from "effect/Boolean"
import * as Config from "effect/Config"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as String from "effect/String"

class DatabaseConfigurationError extends Data.TaggedError("DatabaseConfigurationError")<{}> {}

// The stack refuses live mode. Only a disposable loopback origin can disable TLS.
const JobsPostgres = Cloudflare.Hyperdrive.Connection(
  "JobsPostgres",
  Effect.gen(function* () {
    const configured = yield* Config.Redacted("EXAMPLE_DATABASE_URL")

    const url = yield* Effect.try({
      try: () => new URL(Redacted.value(configured)),
      catch: () => new DatabaseConfigurationError()
    })

    yield* Effect.when(
      Effect.fail(new DatabaseConfigurationError()),
      Effect.succeed(
        (url.protocol !== "postgres:" && url.protocol !== "postgresql:") ||
          url.hostname !== "127.0.0.1" ||
          url.pathname.length <= 1 ||
          url.username === ""
      )
    )

    const origin = yield* Effect.try({
      try: () => ({
        scheme: "postgres" as const,
        host: url.hostname,
        port: Boolean.match(url.port === "", { onTrue: () => 5432, onFalse: () => Number(url.port) }),
        database: decodeURIComponent(String.slice(url.pathname, 1)),
        user: decodeURIComponent(url.username),
        password: Redacted.make(decodeURIComponent(url.password))
      }),
      catch: () => new DatabaseConfigurationError()
    })

    return {
      origin,
      dev: { ...origin, sslmode: "disable" as const },
      caching: { disabled: true }
    }
  }).pipe(Effect.orDie)
)

// `cloudflare:sockets` is available only in the Worker. Keep it out of the
// Alchemy control plane by loading the transport inside the invocation.
const open = Effect.fnUntraced(function* (binding: Cloudflare.Hyperdrive.ConnectClient) {
  const Pg = yield* Effect.promise(() => import("drizzle-orm/postgres/effect/cf"))
  const url = yield* binding.connectionString

  const services = yield* Layer.build(
    Pg.DrizzlePostgresClient.layer({
      url,
      maxConnections: 1,
      connectTimeout: "3 seconds",
      applicationName: "billing-worker",
      prepare: false,
      reconnect: false,
      ssl: false
    })
  )

  return yield* Pg.makeWithDefaults().pipe(Effect.provideContext(services))
})

export class Database extends Context.Service<Database, Effect.Success<ReturnType<typeof open>>>()(
  "billing/Database"
) {}

export const connection = Effect.gen(function* () {
  const resource = yield* JobsPostgres
  const binding = yield* Cloudflare.Hyperdrive.Connect(resource)

  return Layer.effect(Database, open(binding))
}).pipe(Effect.provide(Cloudflare.Hyperdrive.ConnectBinding))
