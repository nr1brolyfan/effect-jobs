import * as Effect from "effect/Effect"
import type { Service } from "../core/Store.js"
import * as Claims from "./Claims.js"
import * as Commands from "./Commands.js"
import * as Operations from "./Operations.js"
import * as Queries from "./Queries.js"
import type * as Records from "./Records.js"
import * as Settlement from "./Settlement.js"
import * as Triggers from "./Triggers.js"

/** One state machine, including the test store. The client owns transactional scope and commit. */
export const make = (storage: Records.Storage): Service => ({
  ...Commands.make(storage),
  ...Operations.make(storage),
  ...Claims.make(storage),
  ...Settlement.make(storage),
  ...Triggers.make(storage, (entry) =>
    Effect.flatMap(Queries.now, (now) => Effect.asVoid(Commands.cancel(storage, entry.row, now)))
  )
})
