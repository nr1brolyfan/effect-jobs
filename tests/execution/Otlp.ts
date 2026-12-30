import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { assert } from "vitest"

const resource = Schema.optionalKey(
  Schema.Struct({
    attributes: Schema.optionalKey(Schema.Array(Schema.Unknown))
  })
)

const span = Schema.Struct({ name: Schema.String, spanId: Schema.String, traceId: Schema.String })

const resourceSpans = Schema.Array(
  Schema.Struct({
    resource,
    scopeSpans: Schema.Array(Schema.Struct({ spans: Schema.Array(span) }))
  })
)

const parseTrace = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Struct({ resourceSpans })))

export const decodeTrace = (body: unknown) => {
  const trace = parseTrace(body)
  assert.ok(Result.isSuccess(trace))

  return trace.success
}

const log = Schema.Struct({
  body: Schema.optionalKey(Schema.Struct({ stringValue: Schema.optionalKey(Schema.String) }))
})

const scopeLogs = Schema.Array(Schema.Struct({ logRecords: Schema.optionalKey(Schema.Array(log)) }))

const metric = Schema.Struct({ name: Schema.String })

const scopeMetrics = Schema.Array(Schema.Struct({ metrics: Schema.Array(metric) }))

const isFrame = Schema.is(
  Schema.Struct({
    resourceSpans: Schema.optionalKey(resourceSpans),
    resourceLogs: Schema.optionalKey(Schema.Array(Schema.Struct({ resource, scopeLogs }))),
    resourceMetrics: Schema.optionalKey(Schema.Array(Schema.Struct({ resource, scopeMetrics })))
  })
)

// Keep all exporter fields so the leak checks also cover unmodeled metadata.
export const decodeFrame = (body: string) => {
  const decoded = Schema.decodeResult(Schema.fromJsonString(Schema.Unknown))(body)
  assert.ok(Result.isSuccess(decoded))
  const frame = decoded.success
  assert.ok(isFrame(frame))

  return frame
}
