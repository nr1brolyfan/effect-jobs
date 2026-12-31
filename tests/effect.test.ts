import { expect, it } from "@effect/vitest"
import * as Array from "effect/Array"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"

it.effect("provides an Effect 4 service through a Layer", () =>
  Effect.gen(function* () {
    class Greeting extends Context.Service<Greeting, { readonly message: Effect.Effect<string> }>()(
      "effect-jobs/tests/Greeting"
    ) {}

    const message = Effect.succeed("hello")

    const live = Layer.succeed(Greeting, { message })

    const program = Effect.gen(function* () {
      const greeting = yield* Greeting

      return yield* greeting.message
    })

    expect(yield* program.pipe(Effect.provide(live))).toBe("hello")
  })
)

it.effect("decodes untrusted payloads and reports Schema failures", () =>
  Effect.gen(function* () {
    const Payload = Schema.Struct({ message: Schema.String })
    const valid: unknown = { message: "hello" }
    const invalid: unknown = { message: 42 }
    const decode = Schema.decodeUnknownEffect(Payload, { onExcessProperty: "error" })

    expect(yield* decode(valid)).toEqual({ message: "hello" })

    expect(yield* decode(invalid).pipe(Effect.result)).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "SchemaError" }
    })
  })
)

it.effect("releases a scoped resource after a typed failure", () =>
  Effect.gen(function* () {
    const events = yield* Ref.make<ReadonlyArray<string>>([])

    const resource = Effect.acquireRelease(
      Ref.update(events, Array.append("acquire")).pipe(Effect.as("resource")),
      () => Ref.update(events, Array.append("release"))
    )

    const program = Effect.gen(function* () {
      yield* resource

      return yield* Effect.fail("expected_failure")
    })

    expect(yield* program.pipe(Effect.scoped, Effect.result)).toMatchObject({
      _tag: "Failure",
      failure: "expected_failure"
    })

    expect(yield* Ref.get(events)).toEqual(["acquire", "release"])
  })
)
