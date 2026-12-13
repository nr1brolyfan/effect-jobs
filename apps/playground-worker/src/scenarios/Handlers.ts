import { profiles } from "@effect-jobs/playground-contracts/ScenarioFailures"
import { Cause, Effect, Layer, Match } from "effect"
import * as FailureCode from "effect-jobs/FailureCode"
import type { HandlerInput } from "effect-jobs/JobContract"
import { JobFailures } from "effect-jobs/JobFailure"
import * as Group from "effect-jobs/JobGroup"
import * as Codec from "effect-jobs/JobPayloadCodec"
import { operationSpan } from "../OperationSpan.js"
import { FakeProvider, type FakeProviderService, type ProviderFailure } from "../providers/FakeProvider.js"
import * as Definitions from "./Definitions.js"

const codes = FailureCode.define({
  invariant: "provider_invariant",
  conflict: "provider_payload_conflict",
  capacity: "provider_ledger_full",
  codec: "scenario_codec_invalid"
})

export const toJobFailure = (workload: Definitions.ProviderWorkload, payload: Definitions.Payload) => {
  const profile = profiles[workload]
  // Replaying the same order must report the same cause across attempts.
  const variant = payload.order.charCodeAt(payload.order.length - 1)
  const code = (kind: keyof typeof profile) => profile[kind][variant % profile[kind].length]!.code

  return Match.type<ProviderFailure>().pipe(
    Match.tag("RetryRejected", () => JobFailures.Retry({ code: code("retry") })),
    Match.tag("TerminalRejected", () => JobFailures.Dead({ code: code("dead") })),
    Match.tag("ReviewRequired", () => JobFailures.Isolate({ code: code("isolated") })),
    Match.tag("InvariantViolation", () => JobFailures.Isolate({ code: codes.invariant })),
    Match.tag("ResponseLost", () => JobFailures.OutcomeUnknown()),
    Match.tag("PayloadConflict", () => JobFailures.Isolate({ code: codes.conflict })),
    Match.tag("LedgerFull", () => JobFailures.Dead({ code: codes.capacity })),
    Match.exhaustive
  )
}

const deliver = (
  provider: FakeProviderService,
  workload: Definitions.ProviderWorkload,
  input: HandlerInput<Definitions.Payload>,
  semanticProjection: Uint8Array
) =>
  provider
    .execute({
      sandbox: input.payload.sandbox,
      producer: input.context.producer,
      workload,
      behavior: input.payload.behavior,
      semanticProjection
    })
    .pipe(
      Effect.catchCause((cause) => Effect.failCause(Cause.map(cause, toJobFailure(workload, input.payload))))
    )

export const execute = (workload: Exclude<Definitions.Workload, "private-data-export">) =>
  Effect.fnUntraced(function* (input: HandlerInput<Definitions.Payload>) {
    const provider = yield* FakeProvider

    const encoded = yield* Codec.encodeJobPayload(Definitions.Payload, input.payload).pipe(
      Effect.catchCause((cause) =>
        Effect.failCause(Cause.map(cause, () => JobFailures.Isolate({ code: codes.codec })))
      )
    )

    yield* deliver(provider, workload, input, encoded.semanticProjectionBytes)
  }, operationSpan("Playground.execute"))

export const executeExport = Effect.fnUntraced(function* (input: HandlerInput<Definitions.ExportPayload>) {
  const definitions = yield* Definitions.Definitions

  const provider = yield* FakeProvider

  if (
    input.payload.document.subject !== input.payload.actor ||
    input.payload.document.tenant !== input.payload.tenant
  ) {
    return yield* Effect.fail(JobFailures.Isolate({ code: codes.invariant }))
  }

  const encoded = yield* Codec.encodeJobPayload(definitions.ExportPayload, input.payload).pipe(
    Effect.catchCause((cause) =>
      Effect.failCause(Cause.map(cause, () => JobFailures.Isolate({ code: codes.codec })))
    )
  )

  yield* deliver(provider, "private-data-export", input, encoded.semanticProjectionBytes)
}, operationSpan("Playground.executeExport"))

export const executeSyntheticExport = Effect.fnUntraced(function* (
  input: HandlerInput<Definitions.SyntheticExportPayload>
) {
  const definitions = yield* Definitions.Definitions

  const provider = yield* FakeProvider

  if (
    input.payload.document.subject !== input.payload.actor ||
    input.payload.document.tenant !== input.payload.tenant
  ) {
    return yield* Effect.fail(JobFailures.Isolate({ code: codes.invariant }))
  }

  const encoded = yield* Codec.encodeJobPayload(definitions.SyntheticExportPayload, input.payload).pipe(
    Effect.catchCause((cause) =>
      Effect.failCause(Cause.map(cause, () => JobFailures.Isolate({ code: codes.codec })))
    )
  )

  yield* deliver(provider, "synthetic-document-export", input, encoded.semanticProjectionBytes)
}, operationSpan("Playground.executeSyntheticExport"))

// Complete group implementation; importing this module installs nothing.
// Provide the same FakeProvider Layer and DocumentKeys Layer for all handlers.
export const layerNoDeps = Layer.unwrap(
  Effect.map(Definitions.Definitions, (definitions) =>
    Group.handlers(definitions.group, (handlers) =>
      handlers
        .handle("welcomeEmail", execute("welcome-email"))
        .handle("imageProcessing", execute("image-processing"))
        .handle("webhookDelivery", execute("webhook-delivery"))
        .handle("syntheticDocumentExport", executeSyntheticExport)
        .handle("privateDataExport", executeExport)
        .handle("catalogSync", execute("catalog-sync"))
        .handle("simulatedPayment", execute("simulated-payment"))
    )
  )
)
