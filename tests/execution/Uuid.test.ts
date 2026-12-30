import { expect, it, vi } from "@effect/vitest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { Job, Jobs } from "../../src/index.ts"
import * as TestJobs from "../../src/TestJobs.ts"

const Work = Job.make("Work")
const handler = Work.handle(() => Effect.void)
const layer = Jobs.client(Work).pipe(Layer.provideMerge(TestJobs.layer))

it.effect("draws a fresh UUID per run and only generates a worker ID when omitted", () => {
  const bytes = vi
    .fn((size: number) => new Uint8Array(size).fill(1))
    .mockImplementationOnce((size) => new Uint8Array(size))

  return Effect.gen(function* () {
    const first = yield* Work.submit()
    const second = yield* Work.submit()
    expect(first.id).toBe("00000000-0000-4000-8000-000000000000")
    expect(second.id).toBe("01010101-0101-4101-8101-010101010101")

    yield* Layer.build(Jobs.worker(handler, { id: "fixed" }))
    expect(bytes).toHaveBeenCalledTimes(2)
    yield* Layer.build(Jobs.worker(handler))
    expect(bytes).toHaveBeenCalledTimes(3)
  }).pipe(Effect.provide(layer), Effect.provideService(SecureRandom.SecureRandom, SecureRandom.make(bytes)))
})
