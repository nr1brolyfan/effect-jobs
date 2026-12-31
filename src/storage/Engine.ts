import * as Effect from "effect/Effect"
import type { Service } from "../core/Store.ts"
import * as Uuid from "../core/Uuid.ts"
import * as Claims from "./Claims.ts"
import * as Commands from "./Commands.ts"
import * as Operations from "./Operations.ts"
import * as Queries from "./Queries.ts"
import type * as Records from "./Records.ts"
import * as Settlement from "./Settlement.ts"
import * as Triggers from "./Triggers.ts"

/** One state machine, including the test store. The client owns transactional scope and commit. */
const assemble = (storage: Records.Storage): Service => ({
  ...Commands.make(storage),
  ...Operations.make(storage),
  ...Claims.make(storage),
  ...Settlement.make(storage),
  ...Triggers.make(storage, (entry) =>
    Effect.flatMap(Queries.now, (now) => Effect.asVoid(Commands.cancel(storage, entry.row, now)))
  )
})

export const make = (storage: Omit<Records.Storage, "nextId">) =>
  Effect.map(Uuid.generator, (nextId) => assemble({ ...storage, nextId }))
