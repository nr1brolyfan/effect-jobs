/** Explicit, isolated memory storage. Reuse the service to restart a worker over the same state. */
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { Store } from "./core/Store.js"
import * as Engine from "./storage/Engine.js"
import * as Memory from "./storage/Memory.js"

export const make = Effect.map(Memory.make, Engine.make)
export const layer = Layer.effect(Store, make)
