import { Effect, Layer, Match } from "effect"
import {
  FakeProvider,
  InvariantViolation,
  LedgerFull,
  PayloadConflict,
  ResponseLost,
  RetryRejected,
  ReviewRequired,
  TerminalRejected,
  type ProviderIdentity,
  type ProviderFailure
} from "./FakeProvider.js"

const key = (identity: ProviderIdentity) =>
  JSON.stringify([
    identity.sandbox.sandboxId,
    identity.sandbox.generation,
    identity.producer.operation,
    identity.producer.operationId,
    identity.producer.slot
  ])

// One fresh, bounded, in-memory ledger per Layer acquisition. No hosted durability claim.
// The executor must scope this Layer to a sandbox and fence invocation on generation/expiry.
export const layer = Layer.sync(FakeProvider, () => {
  const ledger = new Map<string, { signature: string; accepted: boolean; invocations: number }>()

  return FakeProvider.of({
    execute: (command) =>
      Effect.gen(function* () {
        // Snapshot mutable bytes before yielding. Signature stays private in the ledger.
        const projection = new Uint8Array(command.semanticProjection)

        const digest = yield* Effect.tryPromise({
          try: () => crypto.subtle.digest("SHA-256", projection),
          catch: () => new InvariantViolation()
        })

        const signature = JSON.stringify([
          command.workload,
          command.behavior,
          Array.from(new Uint8Array(digest))
        ])

        // Bounded cooperative synthetic work, no actual image CPU or network traffic.
        if (command.workload === "image-processing") {
          yield* Effect.sleep("20 millis")
        }

        const failure = yield* Effect.sync((): ProviderFailure | undefined => {
          const id = key(command)
          const previous = ledger.get(id)

          if (previous && previous.signature !== signature) {
            return new PayloadConflict()
          }

          if (!previous && ledger.size >= 100) {
            return new LedgerFull()
          }

          const entry = previous ?? { signature, accepted: false, invocations: 0 }
          entry.invocations = Math.min(entry.invocations + 1, 1_000_000)
          ledger.set(id, entry)

          if (entry.accepted) {
            return undefined
          }

          return Match.value(command.behavior).pipe(
            Match.when("retry-then-success", () => {
              if (entry.invocations === 1) {
                return new RetryRejected()
              }

              entry.accepted = true

              return undefined
            }),
            Match.when("dead", () => new TerminalRejected()),
            Match.when("isolated", () => new ReviewRequired()),
            Match.when("success", () => {
              entry.accepted = true

              return undefined
            }),
            Match.when("accepted-response-lost", () => {
              entry.accepted = true

              return new ResponseLost()
            }),
            Match.exhaustive
          )
        })

        if (failure) {
          return yield* failure
        }
      }),
    inspect: (identity) =>
      Effect.sync(() => {
        const entry = ledger.get(key(identity))

        return entry === undefined
          ? undefined
          : {
              source: "mock" as const,
              accepted: entry.accepted,
              invocations: entry.invocations,
              effects: entry.accepted ? (1 as const) : (0 as const)
            }
      })
  })
})
