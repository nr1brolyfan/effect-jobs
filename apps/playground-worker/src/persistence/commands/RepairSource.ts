import { ApplicationRelations } from "@effect-jobs/playground-contracts/Jobs"
import {
  canonicalJson,
  hasRecordedRejection,
  JobRepairReason,
  type JobRepairCommand,
  type JobResolutionCommand
} from "@effect-jobs/playground-contracts/Repairs"
import type { SandboxRef } from "@effect-jobs/playground-contracts/Sandbox"
import { Effect, Match, Schema } from "effect"
import * as Codec from "effect-jobs/JobPayloadCodec"
import * as Definitions from "../../scenarios/Definitions.js"
import * as OperatorSource from "./OperatorSource.js"

export class RepairSourceRejected extends Schema.TaggedError<RepairSourceRejected>()("RepairSourceRejected", {
  reason: JobRepairReason
}) {}
const rejected = (reason: JobRepairReason) => new RepairSourceRejected({ reason })

export { canonicalJson }

const sha256 = (value: string) =>
  Effect.tryPromise({
    // WebCrypto FFI, no keys or retained mutable input.
    try: async () =>
      Array.from(
        new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
        (byte) => byte.toString(16).padStart(2, "0")
      ).join(""),
    catch: () => rejected("unavailable")
  })

const canonical = (input: unknown, maximum = 65536) =>
  Effect.suspend(() => Effect.fromResult(canonicalJson(input, maximum))).pipe(
    Effect.mapError(() => rejected("invalid-input"))
  )

export const digestJson = (value: unknown) => canonical(value, 131072).pipe(Effect.flatMap(sha256))
export const commandDigest = (command: JobRepairCommand | JobResolutionCommand) =>
  Effect.gen(function* () {
    const payload = yield* Effect.try({
      // The has/get traps are foreign JavaScript operations, not validation.
      try: () => ("payload" in command ? { value: command.payload } : undefined),
      catch: () => rejected("invalid-input")
    })

    if (payload !== undefined) {
      yield* canonical(payload.value)
    }

    return yield* canonical(command, 131072).pipe(Effect.flatMap(sha256))
  })
export const producerIdentity = (command: JobRepairCommand) =>
  sha256(
    JSON.stringify([
      command.sandbox.sandboxId,
      command.sandbox.generation,
      command.requestId,
      command.jobId,
      command.action
    ])
  ).pipe(
    Effect.map((operationId) =>
      Object.freeze({ operation: "playground.repair", operationId, slot: "replacement" })
    )
  )

export const artifact = (row: Readonly<Record<string, unknown>>) =>
  OperatorSource.artifact(row).pipe(Effect.mapError((error) => rejected(error.reason)))

export const knownFailure = (row: Readonly<Record<string, unknown>>): boolean =>
  hasRecordedRejection({
    state: row.state,
    accepted: row.accepted,
    invocations: row.invocations,
    failureCode: row.last_failure_code
  })

export const investigate = (row: Readonly<Record<string, unknown>>, command: JobRepairCommand) => {
  return Match.value(command.investigation).pipe(
    Match.tag("KnownFailure", () =>
      knownFailure(row)
        ? Effect.succeed("KnownFailure" as const)
        : Effect.fail(rejected("investigation-required"))
    ),
    Match.tag("ConfirmedNotApplied", () =>
      row.state === "Isolated"
        ? Effect.succeed("KnownFailure" as const)
        : Effect.fail(rejected("investigation-required"))
    ),
    Match.tag("AcceptDuplicateRisk", () => Effect.succeed("Unknown" as const)),
    Match.tag("Unconfirmed", () => Effect.fail(rejected("investigation-required"))),
    Match.exhaustive
  )
}

const fieldChanges = (
  before: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>>,
  keys: ReadonlyArray<string>,
  prefix: string
) =>
  Effect.forEach(keys, (key) =>
    Effect.gen(function* () {
      const left = yield* canonical(before[key])
      const right = yield* canonical(after[key])

      return left === right ? [] : [{ kind: "Changed" as const, path: `${prefix}/${key}` }]
    })
  ).pipe(Effect.map((changes) => changes.flat()))

export const changedPaths = (before: Definitions.Payload, after: Definitions.Payload) =>
  fieldChanges(before, after, Object.keys(Definitions.Payload.fields), "")

// A corrected artifact can replace missing/corrupt old bytes. Invariant authority
// comes from retained association identity; valid old bytes constrain it further.
export const replacement = (row: Readonly<Record<string, unknown>>, current: SandboxRef, input: unknown) =>
  Effect.gen(function* () {
    const definitions = yield* Definitions.Definitions

    const selected = yield* OperatorSource.definition(row).pipe(
      Effect.mapError((error) => rejected(error.reason))
    )

    const synthetic = selected === definitions.SyntheticDocumentExport

    if ("document" in selected.payload.fields && !synthetic) {
      return yield* rejected("encrypted-correction-unavailable")
    }

    // Decode/authenticate the encoded envelope, never accept a plaintext document.
    const nextSynthetic = synthetic
      ? yield* Schema.decodeUnknownEffect(definitions.SyntheticExportPayload)(input, {
          onExcessProperty: "error"
        }).pipe(Effect.mapError(() => rejected("invalid-payload")))
      : null

    const next =
      nextSynthetic ??
      (yield* Schema.decodeUnknownEffect(Definitions.Payload)(input, {
        onExcessProperty: "error"
      }).pipe(Effect.mapError(() => rejected("invalid-payload"))))

    if (
      nextSynthetic &&
      (nextSynthetic.document.subject !== next.actor || nextSynthetic.document.tenant !== next.tenant)
    ) {
      return yield* rejected("invalid-payload")
    }

    if (next.sandbox.sandboxId !== current.sandboxId || next.sandbox.generation !== current.generation) {
      return yield* rejected("invalid-payload")
    }

    const relations = yield* Schema.decodeUnknownEffect(ApplicationRelations)(row.relations).pipe(
      Effect.mapError(() => rejected("invalid-payload"))
    )

    if (relations.syntheticActor !== next.actor || relations.syntheticOrderId !== next.order) {
      return yield* rejected("invalid-payload")
    }

    const oldSynthetic = synthetic
      ? yield* artifact(row).pipe(
          Effect.flatMap((bytes) => Codec.decodeJobPayload(definitions.SyntheticExportPayload, bytes)),
          Effect.catchTags({ RepairSourceRejected: () => Effect.succeed(null) }),
          Effect.catchTags({ JobPayloadCodecError: () => Effect.succeed(null) })
        )
      : null

    const old = synthetic
      ? oldSynthetic
      : yield* artifact(row).pipe(
          Effect.flatMap((bytes) => Codec.decodeJobPayload(Definitions.Payload, bytes)),
          Effect.catchTags({ RepairSourceRejected: () => Effect.succeed(null) }),
          Effect.catchTags({ JobPayloadCodecError: () => Effect.succeed(null) })
        )

    if (
      old &&
      (old.actor !== next.actor ||
        old.tenant !== next.tenant ||
        old.order !== next.order ||
        old.sandbox.sandboxId !== current.sandboxId ||
        old.sandbox.generation !== current.generation)
    ) {
      return yield* rejected("invalid-payload")
    }

    // Tenant remains server-owned even when old bytes are corrupt/missing. The
    // serial registrar must add validated syntheticTenant to retained relations.
    if (!old && relations.syntheticTenant !== next.tenant) {
      return yield* rejected("invalid-payload")
    }

    // Compare authenticated values: sealing an unchanged document produces new bytes.
    const changes = old
      ? [
          ...(yield* changedPaths(old, next)),
          ...(oldSynthetic && nextSynthetic
            ? yield* fieldChanges(
                oldSynthetic.document,
                nextSynthetic.document,
                Object.keys(nextSynthetic.document),
                "/document"
              )
            : [])
        ]
      : null

    if (changes?.length === 0) {
      return yield* rejected("invalid-payload")
    }

    if (nextSynthetic) {
      return { _tag: "Synthetic" as const, payload: nextSynthetic, changes }
    }

    const encoded = yield* Codec.encodeJobPayload(Definitions.Payload, next).pipe(
      Effect.mapError(() => rejected("invalid-payload"))
    )

    yield* Codec.decodeJobPayload(Definitions.Payload, encoded).pipe(
      Effect.mapError(() => rejected("invalid-payload"))
    )

    return {
      _tag: "Plain" as const,
      definition: selected,
      payload: next,
      changes
    }
  })
