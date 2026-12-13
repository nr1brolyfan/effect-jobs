import * as Jobs from "@effect-jobs/playground-contracts/Jobs"
import { Generation, SandboxRef, type SandboxAccess } from "@effect-jobs/playground-contracts/Sandbox"
import { JobsRead, PlaygroundError } from "@effect-jobs/playground-contracts/Services"
import { Effect, Match, Schema, Struct } from "effect"
import { recover, response } from "../HttpDiagnostics.js"

const SandboxQuery = Schema.Struct({
  ...SandboxRef.fields,
  generation: Schema.NumberFromString.pipe(Schema.decodeTo(Generation))
})

const DetailQuery = Schema.Struct({ ...Jobs.JobDetailRequest.fields, sandbox: SandboxQuery })

const paging = {
  limit: Schema.NumberFromString.pipe(Schema.decodeTo(Jobs.ListJobs.fields.limit)),
  cursor: Jobs.ListJobs.fields.cursor
}

const DetailPageQuery = Schema.Struct({ ...DetailQuery.fields, ...paging })

const timestamp = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[1-9]\d{0,15}$/u)),
  Schema.decodeTo(Schema.NumberFromString)
)

const ListQuery = Schema.Struct({
  sandbox: SandboxQuery,
  ...paging,
  filters: Schema.Struct({
    ...Jobs.JobFilters.fields,
    updatedFrom: timestamp.pipe(Schema.optional),
    updatedBefore: timestamp.pipe(Schema.optional),
    needsAttention: Schema.Literal("true").transform(true).pipe(Schema.optional)
  }).pipe(Schema.decodeTo(Jobs.JobFilters))
})

const decodeQuery = <S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  input: unknown
) =>
  Schema.decodeUnknownEffect(schema)(input, { onExcessProperty: "error" }).pipe(
    Effect.mapError(() => new PlaygroundError({ code: "invalid-request" }))
  )

// The route owner authenticates the HttpOnly capability BEFORE calling this.
// `access` is trusted Context output, never decoded from request parameters.
// Path matching is owned by Routes.ts; this handler only implements GET reads.
export const handle = (
  access: SandboxAccess,
  request: Request,
  operation: "list" | "detail" | "problems" | "history" | "related"
) =>
  Effect.gen(function* () {
    if (request.method !== "GET" || request.url.length > 4096) {
      return yield* new PlaygroundError({ code: "invalid-request" })
    }

    const url = new URL(request.url)

    const allowed = Match.value(operation).pipe(
      Match.whenOr("list", "problems", () => [
        "sandboxId",
        "generation",
        ...Jobs.filterKeys,
        "limit",
        "cursor"
      ]),
      Match.when("detail", () => ["sandboxId", "generation", "jobId"]),
      Match.whenOr("history", "related", () => ["sandboxId", "generation", "jobId", "limit", "cursor"]),
      Match.exhaustive
    )

    for (const key of url.searchParams.keys()) {
      if (!allowed.includes(key) || url.searchParams.getAll(key).length !== 1) {
        return yield* new PlaygroundError({ code: "invalid-request" })
      }
    }

    const params = Object.fromEntries(url.searchParams)
    const sandbox = Struct.pick(params, ["sandboxId", "generation"])
    const service = yield* JobsRead

    if (operation === "detail") {
      const input = yield* decodeQuery(DetailQuery, { sandbox, jobId: params.jobId })

      return response(yield* service.detail(access, input))
    }

    const page = { sandbox, limit: params.limit ?? "25", ...Struct.pick(params, ["cursor"]) }

    if (operation === "history" || operation === "related") {
      const input = yield* decodeQuery(DetailPageQuery, { ...page, jobId: params.jobId })

      return response(
        operation === "history"
          ? yield* service.history(access, input)
          : yield* service.related(access, input)
      )
    }

    const input = yield* decodeQuery(ListQuery, { ...page, filters: Struct.pick(params, Jobs.filterKeys) })

    return response(
      operation === "problems" ? yield* service.problems(access, input) : yield* service.list(access, input)
    )
  }).pipe(recover("read", operation))
