import * as BunDb from "@effect/sql-sqlite-bun/SqliteClient"
import * as Db from "drizzle-orm/effect-sqlite-bun"
import { Jobs } from "effect-jobs"
import * as Sqlite from "effect-jobs/sqlite"
import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import { migrate } from "../src/persistence/Setup.ts"
import { demoWorker, privateWorker, seed, services } from "../src/Storefront.ts"

export const open = Effect.fnUntraced(function* (scope: Scope.Scope, sandbox: string | null) {
  const connection = yield* Layer.buildWithScope(
    BunDb.layer({ filename: ":memory:", foreignKeys: true }),
    scope
  )

  const db = yield* Db.makeWithDefaults().pipe(Effect.provide(connection))
  yield* db.transaction(migrate)

  const context = yield* Layer.buildWithScope(
    Layer.merge(
      services,
      Boolean.match(sandbox === null, { onTrue: () => demoWorker, onFalse: () => privateWorker })
    ).pipe(
      Layer.provide(
        Sqlite.layer(db, {
          namespace: Option.match(Option.fromNullishOr(sandbox || undefined), {
            onSome: (value) => `sandbox/${value}`,
            onNone: () => "demo"
          })
        })
      )
    ),
    scope
  )

  yield* seed.pipe(Effect.provide(context))

  yield* Jobs.run.pipe(
    Effect.provide(context),
    Effect.retry({ times: 3 }),
    Effect.catch(() => Effect.logError("Playground worker stopped")),
    Effect.forkIn(scope)
  )

  return { db, context }
})
