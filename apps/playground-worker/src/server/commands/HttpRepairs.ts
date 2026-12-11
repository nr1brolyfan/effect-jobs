import { Effect, Match, Schema } from "effect"
import {
  Repairs,
  JobRepairCommand,
  JobResolutionCommand,
  JobRepairReceiptRequest,
  JobRepairResult,
  JobResolutionResult
} from "@effect-jobs/playground-contracts/Repairs"
import type { SandboxAccess } from "@effect-jobs/playground-contracts/Sandbox"
import { PlaygroundError } from "@effect-jobs/playground-contracts/Services"
import { notifyCommitted } from "../live/PostCommit.js"
import { commandResponse, recover } from "../HttpDiagnostics.js"

export type Operation = "repair" | "repairReceipt" | "resolution" | "resolutionReceipt"
export const maximumBodyBytes = 128 * 1024
const invalid = () => new PlaygroundError({ code: "invalid-request" })
export const body = (request: Request) =>
  Effect.acquireUseRelease(
    Effect.sync(() => request.body?.getReader()),
    (reader) =>
      reader === undefined
        ? Effect.fail(invalid())
        : Effect.gen(function* () {
            const chunks: Uint8Array[] = []
            let size = 0
            for (;;) {
              const chunk = yield* Effect.tryPromise({
                try: () => reader.read(),
                catch: invalid
              })
              if (chunk.done) {
                break
              }
              size += chunk.value.byteLength
              if (size > maximumBodyBytes) {
                return yield* invalid()
              }
              chunks.push(chunk.value)
            }
            return yield* Effect.try({
              try: () => {
                const bytes = new Uint8Array(size)
                let offset = 0
                for (const chunk of chunks) {
                  bytes.set(chunk, offset)
                  offset += chunk.byteLength
                }
                return JSON.parse(
                  new TextDecoder("utf-8", { fatal: true }).decode(bytes)
                ) as unknown
              },
              catch: invalid
            })
          }),
    (reader) =>
      reader === undefined
        ? Effect.void
        : Effect.tryPromise({ try: () => reader.cancel(), catch: () => undefined }).pipe(
            Effect.ignore,
            Effect.interruptible,
            Effect.timeoutOption(100),
            Effect.ensuring(Effect.sync(() => reader.releaseLock()))
          )
  ).pipe(Effect.timeout("2 seconds"), Effect.mapError(invalid))

// Serial route owner authenticates, enforces LOCAL_PRIVATE and rate limits
// BEFORE invoking this handler. Expected origin is trusted configuration.
export const handle = (
  access: SandboxAccess,
  request: Request,
  operation: Operation,
  expectedOrigin: string
) =>
  Effect.gen(function* () {
    const url = new URL(request.url)
    if (
      request.method !== "POST" ||
      request.url.length > 4096 ||
      url.search !== "" ||
      url.origin !== expectedOrigin ||
      request.headers.get("Origin") !== expectedOrigin ||
      request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !==
        "application/json" ||
      (request.headers.has("Sec-Fetch-Site") &&
        request.headers.get("Sec-Fetch-Site") !== "same-origin")
    ) {
      return yield* invalid()
    }
    const service = yield* Repairs
    const raw = yield* body(request)
    const strict = { onExcessProperty: "error" } as const
    const checked = <S extends Schema.Top & { readonly DecodingServices: never }>(
      schema: S
    ) => Schema.decodeUnknownEffect(schema)(raw, strict).pipe(Effect.mapError(invalid))
    const result = yield* Match.value(operation).pipe(
      Match.when("repair", () =>
        checked(JobRepairCommand).pipe(
          Effect.flatMap((input) => service.execute(access, input))
        )
      ),
      Match.when("repairReceipt", () =>
        checked(JobRepairReceiptRequest).pipe(
          Effect.flatMap((input) => service.receipt(access, input))
        )
      ),
      Match.when("resolution", () =>
        checked(JobResolutionCommand).pipe(
          Effect.flatMap((input) => service.resolve(access, input))
        )
      ),
      Match.when("resolutionReceipt", () =>
        checked(JobRepairReceiptRequest).pipe(
          Effect.flatMap((input) => service.resolutionReceipt(access, input))
        )
      ),
      Match.exhaustive
    )
    return operation === "repair" || operation === "repairReceipt"
      ? yield* Schema.decodeUnknownEffect(JobRepairResult)(result, strict).pipe(
          Effect.mapError(() => new PlaygroundError({ code: "unavailable" }))
        )
      : yield* Schema.decodeUnknownEffect(JobResolutionResult)(result, strict).pipe(
          Effect.mapError(() => new PlaygroundError({ code: "unavailable" }))
        )
  }).pipe(
    recover("repair", operation),
    Effect.flatMap((result) => {
      if (result instanceof Response) {
        return Effect.succeed(result)
      }
      const hint =
        result._tag === "Committed" &&
        (operation === "repair" || operation === "resolution")
          ? notifyCommitted(result.sandbox)
          : Effect.void
      return Effect.andThen(hint, commandResponse("repair", operation, result))
    })
  )
