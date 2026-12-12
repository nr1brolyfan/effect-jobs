// @effect-diagnostics unstableApiUsage:off
import assert from "node:assert/strict"
import type { OtlpTracer } from "effect/observability"

// Read the OTLP trace fields this test asserts, independently of Effect's encoder.
// Unused fixed-width fields (e.g. timestamps) are skipped.
const readFields = (bytes: Uint8Array) => {
  const fields = new Map<number, Array<number | Uint8Array>>()
  let offset = 0

  const varint = () => {
    let value = 0n

    for (let shift = 0n; shift < 70n; shift += 7n) {
      const byte = bytes[offset++]
      assert.ok(byte !== undefined, "truncated protobuf varint")
      value |= BigInt(byte & 0x7f) << shift

      if (byte < 0x80) {
        return value
      }
    }

    assert.fail("overlong protobuf varint")
  }

  const take = (length: number) => {
    assert.ok(length <= bytes.length - offset, "truncated protobuf field")
    const field = bytes.subarray(offset, offset + length)
    offset += length

    return field
  }

  while (offset < bytes.length) {
    const tag = Number(varint())
    const field = Math.floor(tag / 8)
    const wireType = tag % 8
    assert.ok(field > 0)
    let value: number | Uint8Array

    switch (wireType) {
      case 0:
        value = Number(varint())
        break
      case 2:
        value = take(Number(varint()))
        break
      case 1:
        take(8)
        continue
      case 5:
        take(4)
        continue
      default:
        assert.fail(`unexpected protobuf wire type ${wireType}`)
    }

    const values = fields.get(field) ?? []
    values.push(value)
    fields.set(field, values)
  }

  return {
    bytes(field: number) {
      return (fields.get(field) ?? []).map((value) => {
        assert.ok(value instanceof Uint8Array)

        return value
      })
    },
    uint(field: number) {
      const value = fields.get(field)?.[0]
      assert.ok(typeof value === "number")

      return value
    }
  }
}

const decoder = new TextDecoder()

const decodeSpan = (bytes: Uint8Array) => {
  const span = readFields(bytes)

  const hex = (field: number) => {
    const [value] = span.bytes(field)

    return value === undefined ? undefined : Buffer.from(value).toString("hex")
  }

  const attributes = (values: Uint8Array[]) =>
    values.map((value) => {
      const entry = readFields(value)
      const [contents] = entry.bytes(2)
      assert.ok(contents)
      const [string] = readFields(contents).bytes(1)

      return {
        key: decoder.decode(entry.bytes(1)[0]),
        value: string === undefined ? {} : { stringValue: decoder.decode(string) }
      }
    })

  const [statusBytes] = span.bytes(15)
  assert.ok(statusBytes)
  const status = readFields(statusBytes)
  const [message] = status.bytes(2)
  const traceId = hex(1)
  const spanId = hex(2)
  assert.ok(traceId && spanId)

  return {
    traceId,
    spanId,
    parentSpanId: hex(4),
    name: decoder.decode(span.bytes(5)[0]),
    attributes: attributes(span.bytes(9)),
    events: span.bytes(11).map((value) => {
      const event = readFields(value)

      return {
        name: decoder.decode(event.bytes(2)[0]),
        attributes: attributes(event.bytes(3))
      }
    }),
    status: {
      code: status.uint(3),
      ...(message === undefined ? {} : { message: decoder.decode(message) })
    }
  }
}

type WireSpan =
  | OtlpTracer.TraceData["resourceSpans"][number]["scopeSpans"][number]["spans"][number]
  | ReturnType<typeof decodeSpan>

export const decodeTrace = (bytes: Uint8Array, encoding: "json" | "protobuf"): WireSpan[] =>
  encoding === "json"
    ? (JSON.parse(decoder.decode(bytes)) as OtlpTracer.TraceData).resourceSpans.flatMap((resource) =>
        resource.scopeSpans.flatMap((scope) => scope.spans)
      )
    : readFields(bytes)
        .bytes(1)
        .flatMap((resource) =>
          readFields(resource)
            .bytes(2)
            .flatMap((scope) => readFields(scope).bytes(2).map(decodeSpan))
        )
