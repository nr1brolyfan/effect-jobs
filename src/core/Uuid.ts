import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"

const webCrypto = SecureRandom.SecureRandom.pipe(Effect.provide(SecureRandom.layerWebCrypto))

// Resolve the source once at installation. Each execution draws a fresh UUID.
export const generator = Effect.serviceOption(SecureRandom.SecureRandom).pipe(
  Effect.flatMap(Option.match({ onNone: () => webCrypto, onSome: Effect.succeed })),
  Effect.map((random) => random.uuidV4())
)

export const v4 = Effect.flatten(generator)
