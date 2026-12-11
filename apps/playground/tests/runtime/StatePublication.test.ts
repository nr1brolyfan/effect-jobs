import { Deferred, Effect, Fiber } from "effect"
import * as Fixtures from "@effect-jobs/playground-contracts/Fixtures"
import { PlaygroundError } from "@effect-jobs/playground-contracts/Services"
import { describe, expect, it } from "vitest"
import * as Atoms from "../../src/features/jobs/Atoms.js"
import { JobsClient, type Client } from "../../src/features/jobs/Adapter.js"
import * as FixtureClient from "../fixtures/FixtureClient.js"

const sandbox = {
  ...Fixtures.sandbox,
  capabilities: {
    ...Fixtures.sandbox.capabilities,
    runScenario: true,
    resetSandbox: true
  }
}

describe("playground publication ownership", () => {
  it.each(["scenario", "reset"] as const)(
    "discards a late committed %s after revocation without refreshing or replaying",
    async (kind) => {
      const state = Atoms.make(sandbox)
      try {
        await Effect.runPromise(
          Effect.gen(function* () {
            const entered = yield* Deferred.make<void>()
            const release = yield* Deferred.make<void>()
            let descriptions = 0
            let writes = 0
            const respond = <A>(result: A) =>
              Effect.gen(function* () {
                writes++
                yield* Deferred.succeed(entered, undefined)
                yield* Deferred.await(release)
                return result
              })
            const client: Client = {
              ...FixtureClient.client,
              describe: () =>
                Effect.sync(() => {
                  descriptions++
                  return sandbox
                }),
              run: (input) =>
                respond({
                  _tag: "Committed" as const,
                  sandbox: input.sandbox,
                  requestId: input.requestId,
                  jobIds: [Fixtures.detail.job.jobId]
                }),
              reset: (input) =>
                respond({
                  _tag: "Committed" as const,
                  previous: input.sandbox,
                  current: { ...input.sandbox, generation: input.sandbox.generation + 1 },
                  requestId: input.requestId
                })
            }
            yield* Effect.gen(function* () {
              const old = yield* Effect.forkChild(
                state.command(kind, "late-command", "success", 1)
              )
              yield* Deferred.await(entered)
              state.revokeAuthority("sandbox-expired")
              const revoked = state.snapshot()
              yield* Deferred.succeed(release, undefined)
              yield* Fiber.join(old)
              yield* state.command(kind, "another-command", "success", 1)
              expect(writes).toBe(1)
              expect(descriptions).toBe(0)
              expect(state.snapshot()).toEqual({ ...revoked, busy: false })
            }).pipe(Effect.provideService(JobsClient, client))
          })
        )
      } finally {
        state.dispose()
      }
    }
  )

  it("discards a failed receipt lookup after its scope is revoked", async () => {
    const state = Atoms.make(sandbox)
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const client: Client = {
            ...FixtureClient.client,
            run: (input) =>
              Effect.succeed({
                _tag: "OutcomeUnknown",
                sandbox: input.sandbox,
                requestId: input.requestId
              }),
            scenarioReceipt: (request) =>
              Effect.gen(function* () {
                expect(request).toEqual({
                  sandbox: sandbox.ref,
                  requestId: "late-receipt"
                })
                yield* Deferred.succeed(entered, undefined)
                yield* Deferred.await(release)
                return yield* new PlaygroundError({ code: "not-found" })
              })
          }
          yield* Effect.gen(function* () {
            yield* state.command("scenario", "late-receipt", "success", 1)
            const lookup = yield* Effect.forkChild(state.receipt)
            yield* Deferred.await(entered)
            state.revokeAuthority("stale-generation")
            state.restore(null, "New navigation notice")
            yield* Deferred.succeed(release, undefined)
            yield* Fiber.join(lookup)
            expect(state.snapshot()).toMatchObject({
              pending: undefined,
              error: "stale-generation",
              notice: "New navigation notice",
              busy: false
            })
          }).pipe(Effect.provideService(JobsClient, client))
        })
      )
    } finally {
      state.dispose()
    }
  })

  it("publishes the new generation together with cleared problem rows, before any replacement page", async () => {
    const state = Atoms.make(sandbox)
    const problem = {
      rootJobId: Fixtures.detail.job.jobId,
      state: "Open" as const,
      version: 0,
      updatedAt: Fixtures.detail.job.updatedAt,
      activeSuccessorJobId: null,
      outcomeKnowledge: "Unknown" as const,
      resolution: null
    }
    const current = { ...sandbox, ref: { ...sandbox.ref, generation: 2 } }
    let view = sandbox
    const client: Client = {
      ...FixtureClient.client,
      describe: () => Effect.succeed(view),
      problems: (input) =>
        input.sandbox.generation === 2
          ? Effect.fail(new PlaygroundError({ code: "unavailable" }))
          : Effect.succeed({
              ...Fixtures.page,
              items: [{ problem, representative: null }],
              filteredTotal: 1
            })
    }
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* state.filter({ needsAttention: true })
          expect(state.snapshot().problemRows).toEqual([
            { problem, representative: null }
          ])
          const observed: Atoms.State[] = []
          const unsubscribe = state.registry.subscribe(state.stateAtom, (value) => {
            observed.push(value)
          })
          view = current
          yield* state.backgroundRefresh
          unsubscribe()
          expect(observed.length).toBeGreaterThan(0)
          for (const published of observed) {
            expect(published.sandbox.ref.generation === 2).toBe(
              published.problemRows === undefined
            )
          }
          expect(state.snapshot()).toMatchObject({
            sandbox: current,
            problemRows: undefined,
            filters: { needsAttention: true },
            error: "unavailable"
          })
        }).pipe(Effect.provideService(JobsClient, client))
      )
    } finally {
      state.dispose()
    }
  })

  it("fences an automatic detail read when its live snapshot is superseded", async () => {
    const state = Atoms.make(sandbox)
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const jobId = FixtureClient.page.items[0]!.jobId
          let current = true
          const client: Client = {
            ...FixtureClient.client,
            describe: () => Effect.succeed(sandbox),
            detail: (input) =>
              Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(FixtureClient.client.detail(input)),
                Effect.map((detail) => ({
                  ...detail,
                  job: {
                    ...detail.job,
                    lifecycleVersion: detail.job.lifecycleVersion + 1
                  }
                }))
              )
          }
          yield* state.select(jobId)
          const original = state.snapshot().detail
          const old = yield* Effect.forkChild(
            state
              .backgroundRefreshWhen(() => current)
              .pipe(Effect.provideService(JobsClient, client))
          )
          yield* Deferred.await(entered)
          current = false
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(old)
          expect(state.snapshot().detail).toBe(original)
          expect(state.reading()).toBe(false)
        }).pipe(Effect.provideService(JobsClient, FixtureClient.client))
      )
    } finally {
      state.dispose()
    }
  })

  it("releases foreground loading when route restore invalidates the outstanding revision", async () => {
    const state = Atoms.make(sandbox)
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const client: Client = {
            ...FixtureClient.client,
            list: (input) =>
              Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(FixtureClient.client.list(input))
              )
          }
          const old = yield* Effect.forkChild(
            state.refresh.pipe(Effect.provideService(JobsClient, client))
          )
          yield* Deferred.await(entered)
          expect(state.snapshot().loading).toBe(true)
          state.restore(null, "Restored")
          expect(state.snapshot().loading).toBe(false)
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(old)
          expect(state.snapshot().page).toBeUndefined()
          expect(state.snapshot().notice).toBe("Restored")
        })
      )
    } finally {
      state.dispose()
    }
  })
})
