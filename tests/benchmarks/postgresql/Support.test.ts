import { it } from "@effect/vitest"
import * as Array from "effect/Array"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Schema from "effect/Schema"
import * as TestClock from "effect/testing/TestClock"
import { expect, test } from "vitest"
import { plan } from "./Support.ts"
import * as Telemetry from "./Telemetry.ts"

test("requires explicit execution and bounds the workload", () => {
  expect(plan([]).run).toBe(false)

  expect(plan(["--run", "--smoke"])).toStrictEqual({
    run: true,
    duration: 5,
    rate: 20,
    workers: 3,
    capacity: 4,
    total: 100
  })

  expect(plan(["--workers", "8", "--capacity", "3"])).toMatchObject({ workers: 8, capacity: 3 })

  Array.forEach(
    [
      ["--url", "foreign"],
      ["--rate", "NaN"],
      ["--duration", "Infinity"],
      ["--duration", "0"],
      ["--rate", "0.5"],
      ["--workers", "9"],
      ["--capacity", "0"],
      ["--capacity", "33"],
      ["--duration", "3600", "--rate", "500"]
    ],
    (args) => {
      expect(() => plan(args)).toThrow()
    }
  )
})

it.effect("keeps blocked phases visible across windows and counts interrupted work exactly once", () =>
  Effect.gen(function* () {
    const telemetry = Telemetry.phases()
    const entered = yield* Deferred.make<void>()

    const blocked = yield* telemetry
      .measure("cleanup", Effect.andThen(Deferred.succeed(entered, undefined), Effect.never))
      .pipe(Effect.forkChild)

    yield* Deferred.await(entered)
    yield* TestClock.adjust(200)
    expect((yield* telemetry.take).cleanup).toMatchObject({ count: 0, inFlight: 1, oldestMs: 200 })
    yield* TestClock.adjust(300)
    expect((yield* telemetry.take).cleanup).toMatchObject({ count: 0, inFlight: 1, oldestMs: 500 })
    yield* Fiber.interrupt(blocked)
    expect((yield* telemetry.take).cleanup).toMatchObject({ count: 1, errors: 1, inFlight: 0 })
    expect((yield* telemetry.take).cleanup).toMatchObject({ count: 0, errors: 0, oldestMs: 0 })
  })
)

it.effect("separates slow handlers, empty claims and failures without recording private values", () =>
  Effect.gen(function* () {
    const telemetry = Telemetry.phases()
    const work = yield* telemetry.measure("handler", Effect.sleep(250)).pipe(Effect.forkChild)
    yield* TestClock.adjust(250)
    yield* Fiber.join(work)
    yield* telemetry.measure("claim", Effect.undefined, () => 0)
    yield* telemetry.measure("claim", Effect.succeed("private-result"))
    yield* telemetry.measure("submit", Effect.fail("private-error")).pipe(Effect.flip)
    const snapshot = yield* telemetry.take
    expect(snapshot.handler.p99Ms).toBeCloseTo(250, 0)
    expect(snapshot.claim).toMatchObject({ count: 2, empty: 1, units: 1, errors: 0 })
    expect(snapshot.submit).toMatchObject({ count: 1, units: 0, errors: 1 })

    expect(yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(snapshot)).not.toContain(
      "private"
    )
  })
)
