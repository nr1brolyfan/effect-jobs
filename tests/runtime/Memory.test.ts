import { Effect, Layer, Option } from "effect"
import { Jobs } from "../../src/index.js"
import * as Engine from "../../src/storage/Engine.js"
import * as Memory from "../../src/storage/Memory.js"
import * as Storage from "./Storage.js"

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
