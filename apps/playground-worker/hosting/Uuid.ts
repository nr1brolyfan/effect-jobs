import { Effect } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"

export const secureRandom = SecureRandom.SecureRandom.pipe(Effect.provide(SecureRandom.layerWebCrypto))
