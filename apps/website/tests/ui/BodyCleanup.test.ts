import { assert, describe, expect, it } from "vitest"
import { Cause, Effect, Exit, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import * as HttpApplication from "../../../playground-worker/src/server/HttpApplication.js"
import * as HttpCommands from "../../../playground-worker/src/server/commands/HttpCommands.js"
import * as HttpRepairs from "../../../playground-worker/src/server/commands/HttpRepairs.js"
import { Repairs } from "@effect-jobs/playground-contracts/Repairs"
import { Operators } from "@effect-jobs/playground-contracts/Operators"
import { PlaygroundError, Scenarios } from "@effect-jobs/playground-contracts/Services"
import { Application } from "../../../playground-worker/src/server/Services.js"
import { LocalPrivate } from "../../../playground-worker/src/persistence/authority/PrivateMode.js"
import * as Fixtures from "@effect-jobs/playground-contracts/Fixtures"

const origin = "http://localhost:8799"
const request = (stream: ReadableStream<Uint8Array>, path: string) =>
  new Request(`${origin}${path}`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: stream,
    duplex: "half"
  } as RequestInit)

const routes: ReadonlyArray<{
  name: string
  budget: number
  run: (stream: ReadableStream<Uint8Array>) => Effect.Effect<unknown, PlaygroundError>
}> = [
  {
    name: "empty issuance",
    budget: 0,
    run: (stream: ReadableStream<Uint8Array>) =>
      HttpApplication.handle(
        request(stream, "/api/sandbox/issue"),
        origin,
        () => true,
        true
      ).pipe(
        Effect.provideService(LocalPrivate, true),
        Effect.provide(
          Layer.mock(Application, {
            repairs: Effect.runSync(
              Effect.service(Repairs).pipe(Effect.provide(Layer.mock(Repairs, {})))
            )
          })
        )
      )
  },
  {
    name: "command",
    budget: 4096,
    run: (stream: ReadableStream<Uint8Array>) =>
      HttpCommands.handle(
        { sandbox: Fixtures.sandbox },
        request(stream, "/api/scenarios"),
        "run",
        origin
      ).pipe(
        Effect.provide(Layer.merge(Layer.mock(Operators, {}), Layer.mock(Scenarios, {})))
      )
  },
  {
    name: "repair",
    budget: HttpRepairs.maximumBodyBytes,
    run: (stream: ReadableStream<Uint8Array>) =>
      HttpRepairs.body(request(stream, "/api/jobs/repair"))
  }
]

describe.each(routes)("$name stream ownership", (route) => {
  const invalid = async (exit: Exit.Exit<unknown, PlaygroundError> | undefined) => {
    assert(exit)
    if (route.name !== "repair") {
      assert(Exit.isSuccess(exit))
      assert(exit.value instanceof Response)
      expect(exit.value.status).toBe(400)
      expect(await exit.value.json()).toEqual({ code: "invalid-request" })
      return
    }
    assert(Exit.isFailure(exit))
    expect(exit.cause.reasons).toHaveLength(1)
    const reason = exit.cause.reasons[0]!
    assert(Cause.isFailReason(reason))
    expect(reason.error).toBeInstanceOf(PlaygroundError)
    expect(reason.error.code).toBe("invalid-request")
  }

  it.each(["resolve", "reject", "never"] as const)(
    "rejects overflow and releases the lock after %s cancellation",
    async (outcome) => {
      const locksAtCancel: boolean[] = []
      const cancelled = Promise.withResolvers<void>()
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(route.budget + 1))
        },
        cancel() {
          locksAtCancel.push(stream.locked)
          return cancelled.promise
        }
      })
      const exit = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(route.run(stream))
          yield* TestClock.adjust(99)
          expect(locksAtCancel).toEqual([true])
          expect(stream.locked).toBe(true)
          expect(fiber.pollUnsafe()).toBeUndefined()
          if (outcome === "resolve") {
            cancelled.resolve()
          }
          if (outcome === "reject") {
            cancelled.reject(new Error("cancel failed"))
          }
          if (outcome === "never") {
            yield* TestClock.adjust(1)
          }
          yield* TestClock.adjust(0)
          expect(stream.locked).toBe(false)
          return fiber.pollUnsafe()
        }).pipe(Effect.provide(TestClock.layer()))
      )
      await invalid(exit)
    }
  )

  it.each(["interruption", "deadline"] as const)(
    "bounds cleanup of a pending read on %s",
    async (trigger) => {
      const locksAtCancel: boolean[] = []
      let reading = false
      const stream = new ReadableStream<Uint8Array>(
        {
          pull() {
            reading = true
            return new Promise<void>(() => {})
          },
          cancel() {
            locksAtCancel.push(stream.locked)
            return new Promise<void>(() => {})
          }
        },
        { highWaterMark: 0 }
      )
      const exit = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(route.run(stream))
          yield* TestClock.adjust(0)
          expect(reading).toBe(true)
          yield* TestClock.adjust(1999)
          expect(locksAtCancel).toEqual([])
          expect(stream.locked).toBe(true)
          expect(fiber.pollUnsafe()).toBeUndefined()
          if (trigger === "interruption") {
            yield* Effect.forkChild(Fiber.interrupt(fiber))
          }
          yield* TestClock.adjust(trigger === "deadline" ? 1 : 0)
          expect(locksAtCancel).toEqual([true])
          yield* TestClock.adjust(99)
          expect(stream.locked).toBe(true)
          expect(fiber.pollUnsafe()).toBeUndefined()
          yield* TestClock.adjust(1)
          expect(stream.locked).toBe(false)
          return fiber.pollUnsafe()
        }).pipe(Effect.provide(TestClock.layer()))
      )
      if (trigger === "interruption") {
        assert(exit && Exit.isFailure(exit))
        expect(exit.cause.reasons).toHaveLength(1)
        expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true)
      } else {
        await invalid(exit)
      }
    }
  )
})
