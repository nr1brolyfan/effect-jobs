import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { Jobs } from "../../src/index.ts"
import * as Engine from "../../src/storage/Engine.ts"
import * as Memory from "../../src/storage/Memory.ts"
import * as Storage from "./Storage.ts"

Storage.suite((_namespace, test, cleanup) =>
  Effect.flatMap(Memory.make, (memory) => {
    const store = Engine.make(
      Option.match(Option.fromUndefinedOr(cleanup), {
        onNone: () => memory,
        onSome: (cleanup) => ({ ...memory, cleanup })
      })
    )

    return Effect.provide(test, Storage.provide(Layer.succeed(Jobs.Store, store)))
  })
)
