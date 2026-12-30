import * as Pg from "drizzle-orm/postgres/effect"
import * as Effect from "effect/Effect"
import { orders } from "./Database.js"

// #region request
export const placeOrder = (id: string, sku: string, send: (id: string) => Effect.Effect<void, Error>) =>
  Effect.gen(function* () {
    const db = yield* Pg.makeWithDefaults()
    yield* db.insert(orders).values({ id, sku })
    yield* send(id)
  })
// #endregion request
