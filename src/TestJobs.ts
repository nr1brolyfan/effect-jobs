/** Explicit, isolated memory storage. Reuse the service to restart a worker over the same state. */
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { Store } from "./core/Store.ts"
import * as Engine from "./storage/Engine.ts"
import * as Memory from "./storage/Memory.ts"

export const make = Effect.flatMap(Memory.make, Engine.make)
export const layer = Layer.effect(Store, make)
