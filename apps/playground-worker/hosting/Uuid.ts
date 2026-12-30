import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"

export const secureRandom = SecureRandom.SecureRandom.pipe(Effect.provide(SecureRandom.layerWebCrypto))
