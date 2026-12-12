/**
 * @title External APIs, time, and parsing boundaries
 */
import { Clock, Effect, Schema } from "effect"

export class ProviderUnavailable extends Schema.TaggedError<ProviderUnavailable>()(
  "ProviderUnavailable",
  {}
) {}

// Stand-in for a concrete foreign client's documented transport error.
export class TransportRejected extends Error {}

interface Client {
  readonly request: (options: { readonly signal: AbortSignal }) => Promise<unknown>
}

export const request = (client: Client) =>
  Effect.tryPromise({
    try: (signal) => client.request({ signal }),
    catch: (error) => {
      if (error instanceof TransportRejected) return new ProviderUnavailable()
      // Other throws/rejections are defects, not known transport failures.
      throw error
    }
  })

export class InvalidJson extends Schema.TaggedError<InvalidJson>()("InvalidJson", {}) {}

export const parse = (input: string): Effect.Effect<unknown, InvalidJson> =>
  Effect.try({
    try: () => JSON.parse(input) as unknown,
    catch: (error) => {
      if (error instanceof SyntaxError) return new InvalidJson()
      throw error
    }
  })

export const now = Clock.currentTimeMillis

export const Username = Schema.String.pipe(
  Schema.check(Schema.isMinLength(3)),
  Schema.check(Schema.isMaxLength(64))
)

// Prefer Schema combinators or a small explicit parser for security grammars.
// A regex must be static, simple, anchored, reviewed, and covered by boundary tests.

/*
// Avoid fake throwing boundaries around operations that do not throw.
Effect.try({
  try: () => value.replaceAll("-", ""),
  catch: () => new ProviderUnavailable()
})

// Avoid Date.now() in Effect operation logic; Clock/TestClock keeps tests deterministic.
*/
