import { Effect, Match, Schema } from "effect"
import {
  JobDetailRequest,
  ListJobs,
  Cursor
} from "@effect-jobs/playground-contracts/Jobs"
import type { SandboxAccess } from "@effect-jobs/playground-contracts/Sandbox"
import { JobsRead, PlaygroundError } from "@effect-jobs/playground-contracts/Services"
import { recover, response } from "../HttpDiagnostics.js"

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
        "state",
        "name",
        "resolution",
        "needsAttention",
        "limit",
        "cursor"
      ]),
      Match.when("detail", () => ["sandboxId", "generation", "jobId"]),
      Match.whenOr("history", "related", () => [
        "sandboxId",
        "generation",
        "jobId",
        "limit",
        "cursor"
      ]),
      Match.exhaustive
    )
    for (const key of url.searchParams.keys()) {
      if (!allowed.includes(key) || url.searchParams.getAll(key).length !== 1) {
        return yield* new PlaygroundError({ code: "invalid-request" })
      }
    }
    const sandbox = {
      sandboxId: url.searchParams.get("sandboxId"),
      generation: Number(url.searchParams.get("generation"))
    }
    const service = yield* JobsRead
    if (operation === "detail") {
      // Schema decoding remains in JobsRead at the service boundary.
      const input = yield* Schema.decodeUnknownEffect(JobDetailRequest)(
        { sandbox, jobId: url.searchParams.get("jobId") },
        { onExcessProperty: "error" }
      ).pipe(Effect.mapError(() => new PlaygroundError({ code: "invalid-request" })))
      return response(yield* service.detail(access, input))
    }
    if (operation === "history" || operation === "related") {
      const position = url.searchParams.get("cursor")
      const input = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          ...JobDetailRequest.fields,
          limit: ListJobs.fields.limit,
          cursor: Cursor.pipe(Schema.optional)
        })
      )(
        {
          sandbox,
          jobId: url.searchParams.get("jobId"),
          limit: url.searchParams.has("limit")
            ? Number(url.searchParams.get("limit"))
            : 25,
          ...(position === null ? {} : { cursor: position })
        },
        { onExcessProperty: "error" }
      ).pipe(Effect.mapError(() => new PlaygroundError({ code: "invalid-request" })))
      return response(
        operation === "history"
          ? yield* service.history(access, input)
          : yield* service.related(access, input)
      )
    }
    const resolution = url.searchParams.get("resolution")
    const needsAttention = url.searchParams.get("needsAttention")
    if (needsAttention !== null && needsAttention !== "true") {
      return yield* new PlaygroundError({ code: "invalid-request" })
    }
    const state = url.searchParams.get("state")
    const name = url.searchParams.get("name")
    const cursor = url.searchParams.get("cursor")
    const input = yield* Schema.decodeUnknownEffect(ListJobs)(
      {
        sandbox,
        filters: {
          ...(state === null ? {} : { state }),
          ...(name === null ? {} : { name }),
          ...(resolution === null ? {} : { resolution }),
          ...(needsAttention === null ? {} : { needsAttention: true })
        },
        limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : 25,
        ...(cursor === null ? {} : { cursor })
      },
      { onExcessProperty: "error" }
    ).pipe(Effect.mapError(() => new PlaygroundError({ code: "invalid-request" })))
    return response(
      operation === "problems"
        ? yield* service.problems(access, input)
        : yield* service.list(access, input)
    )
  }).pipe(recover("read", operation))
