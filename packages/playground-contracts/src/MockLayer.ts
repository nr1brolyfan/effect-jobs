import { Clock, Effect, Layer, Schema } from "effect"
import { Changes, JobsRead, PlaygroundError, Scenarios } from "./Services.js"
import type { SandboxAccess, SandboxRef } from "./Sandbox.js"
import * as Fixtures from "./Fixtures.js"
import { JobDetailPageRequest, JobDetailRequest, ListJobs } from "./Jobs.js"

// Fixture adapter for UI/transport development. No authority or durable execution.
const authorize = Effect.fnUntraced(function* (
  access: SandboxAccess,
  requested: SandboxRef
) {
  const actual = access.sandbox.ref
  if (
    actual.sandboxId !== Fixtures.sandbox.ref.sandboxId ||
    requested.sandboxId !== actual.sandboxId
  ) {
    return yield* new PlaygroundError({ code: "not-found" })
  }
  if (
    actual.generation !== Fixtures.sandbox.ref.generation ||
    requested.generation !== actual.generation
  ) {
    return yield* new PlaygroundError({ code: "stale-generation" })
  }
  if (
    (yield* Clock.currentTimeMillis) >=
    Math.min(access.sandbox.expiresAt, Fixtures.sandbox.expiresAt)
  ) {
    return yield* new PlaygroundError({ code: "sandbox-expired" })
  }
})

const strict = { onExcessProperty: "error" } as const
const decodeList = Schema.decodeUnknownEffect(ListJobs, strict)
const decodeDetail = Schema.decodeUnknownEffect(JobDetailRequest, strict)
const decodeDetailPage = Schema.decodeUnknownEffect(JobDetailPageRequest, strict)
const invalid = () => new PlaygroundError({ code: "invalid-request" })

// Each fixture collection fits on its first page, even at the minimum limit.
const firstPageOnly = (request: ListJobs | JobDetailPageRequest) =>
  request.cursor === undefined ? Effect.void : Effect.fail(invalid())

const findDetail = (request: JobDetailRequest) =>
  request.jobId === Fixtures.detail.job.jobId
    ? Effect.succeed(Fixtures.detail)
    : Effect.fail(new PlaygroundError({ code: "not-found" }))

const detailPage = Effect.fnUntraced(function* (
  access: SandboxAccess,
  input: JobDetailPageRequest
) {
  const request = yield* decodeDetailPage(input).pipe(Effect.mapError(invalid))
  yield* authorize(access, request.sandbox)
  if (request.jobId.length > 128) {
    return yield* invalid()
  }
  yield* firstPageOnly(request)
  return yield* findDetail(request)
})

export const layer = Layer.mergeAll(
  Layer.succeed(
    JobsRead,
    JobsRead.of({
      list: Effect.fn("MockJobsRead.list")(function* (access, input) {
        const request = yield* decodeList(input).pipe(Effect.mapError(invalid))
        if (
          request.filters.resolution !== undefined ||
          request.filters.needsAttention !== undefined
        ) {
          return yield* invalid()
        }
        yield* authorize(access, request.sandbox)
        yield* firstPageOnly(request)
        const items = Fixtures.page.items.filter(
          (job) =>
            (request.filters.state === undefined ||
              request.filters.state === job.state) &&
            (request.filters.name === undefined ||
              request.filters.name === job.catalog.name)
        )
        return {
          ...Fixtures.page,
          filteredTotal: items.length,
          items: items.slice(0, request.limit)
        }
      }),
      problems: Effect.fn("MockJobsRead.problems")(function* (access, input) {
        const request = yield* decodeList(input).pipe(Effect.mapError(invalid))
        yield* authorize(access, request.sandbox)
        yield* firstPageOnly(request)
        // The completed fixture job has no problem chain.
        return { ...Fixtures.page, items: [], filteredTotal: 0 }
      }),
      history: (access, request) =>
        detailPage(access, request).pipe(Effect.map((detail) => detail.history)),
      related: (access, request) =>
        detailPage(access, request).pipe(Effect.map((detail) => detail.related)),
      detail: Effect.fn("MockJobsRead.detail")(function* (access, input) {
        const request = yield* decodeDetail(input).pipe(Effect.mapError(invalid))
        if (request.jobId.length > 128) {
          return yield* invalid()
        }
        yield* authorize(access, request.sandbox)
        return yield* findDetail(request)
      })
    })
  ),
  Layer.succeed(
    Scenarios,
    Scenarios.of({
      run: Effect.fn("MockScenarios.run")(function* (access, command) {
        yield* authorize(access, command.sandbox)
        return yield* new PlaygroundError({ code: "capability-unavailable" })
      }),
      scenarioReceipt: Effect.fn("MockScenarios.scenarioReceipt")(
        function* (access, request) {
          yield* authorize(access, request.sandbox)
          return yield* new PlaygroundError({ code: "not-found" })
        }
      ),
      resetReceipt: Effect.fn("MockScenarios.resetReceipt")(function* (access, request) {
        yield* authorize(access, request.sandbox)
        return yield* new PlaygroundError({ code: "not-found" })
      }),
      reset: Effect.fn("MockScenarios.reset")(function* (access, command) {
        yield* authorize(access, command.sandbox)
        return yield* new PlaygroundError({ code: "capability-unavailable" })
      })
    })
  ),
  Layer.succeed(
    Changes,
    Changes.of({
      read: Effect.fn("MockChanges.read")(function* (access, request) {
        yield* authorize(access, request.sandbox)
        return {
          sandbox: Fixtures.sandbox.ref,
          mode: "poll-only" as const,
          reconcile: true,
          hints: []
        }
      })
    })
  )
)
