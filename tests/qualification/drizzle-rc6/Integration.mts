// The installed contract checks the pinned SQL driver's exact error channel.
// @effect-diagnostics unstableApiUsage:off
import { DrizzlePostgresClient, makeWithDefaults } from "drizzle-orm/postgres/effect"
import { Context, Duration, Effect } from "effect"
import * as Native from "effect-jobs/PostgreSqlNative"
import type { SqlError } from "effect/sql/SqlError"

export const compose = Effect.gen(function* () {
  const client = yield* DrizzlePostgresClient.DrizzlePostgresClient
  const db = yield* makeWithDefaults()

  return { db, adapter: Native.make({ client, operationTimeout: Duration.seconds(3) }) }
})

class Caller extends Context.Service<Caller, string>()("probe/Caller") {}

const ormTransaction = Effect.gen(function* () {
  const db = yield* makeWithDefaults()

  return yield* db.transaction(() =>
    Effect.gen(function* () {
      const name = yield* Caller

      if (!name) {
        return yield* Effect.fail("missing" as const)
      }

      return name
    })
  )
})

type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
export const typedError: Equal<Effect.Error<typeof ormTransaction>, "missing" | SqlError> = true
export const typedServices: Equal<
  Effect.Services<typeof ormTransaction>,
  Caller | DrizzlePostgresClient.DrizzlePostgresClient
> = true
// @ts-expect-error -- the ORM boundary must not silently widen its error channel to any/unknown.
export const unrelatedError: Effect.Error<typeof ormTransaction> = 0
