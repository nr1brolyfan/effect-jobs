import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as Iterable from "effect/Iterable"
import * as Match from "effect/Match"
import * as MutableRef from "effect/MutableRef"
import * as Order from "effect/Order"
import * as Record from "effect/Record"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { JobPayloadCodecError, maximumJobPayloadDepth } from "./Artifact.js"

const encoder = new TextEncoder()
const encodeScalar = Schema.encodeResult(Schema.fromJsonString(Schema.Unknown))
// Unicode mode consumes paired surrogates as one code point.
const validScalars = (value: string): boolean => !/[\ud800-\udfff]/u.test(value)
const invalid = () => new JobPayloadCodecError({ reason: "invalid-json-value" })

const codecError = (error: unknown) =>
  Match.value(error).pipe(
    Match.when(Match.instanceOf(JobPayloadCodecError), (cause) => cause),
    Match.orElse(invalid)
  )

const reflect = <A>(read: () => A) => Result.try({ try: read, catch: codecError })

const ensure = (condition: boolean, error = invalid) =>
  Boolean.match(condition, {
    onTrue: () => Result.succeed(undefined),
    onFalse: () => Result.fail(error())
  })

const checkDepth = (depth: number) =>
  ensure(!(depth > maximumJobPayloadDepth), () => new JobPayloadCodecError({ reason: "payload-too-deep" }))

const isContainer = (item: unknown): item is object => item !== null && typeof item === "object"

const classify = (item: object) =>
  reflect(() => {
    const array = Array.isArray(item)

    return {
      array,
      plain: array || Object.getPrototypeOf(item) === Object.prototype || Object.getPrototypeOf(item) === null
    }
  })

const checkSize = (item: object, count: number) =>
  Result.gen(function* () {
    const size = yield* reflect(() =>
      Match.value(item).pipe(
        Match.when(
          (value: object): value is ReadonlyArray<unknown> => Array.isArray(value),
          (values) => values.length
        ),
        Match.orElse(() => 0)
      )
    )

    yield* ensure(count === size + 1)
  })

const validKey = (descriptors: PropertyDescriptorMap, key: PropertyKey): key is string => {
  const descriptor = descriptors[key]

  return typeof key === "string" && validScalars(key) && !!descriptor?.enumerable && "value" in descriptor
}

export const canonicalText = (
  value: unknown,
  maximum: number,
  reason: "payload-too-large" | "projection-too-large",
  rootDepth = 0
): Result.Result<string, JobPayloadCodecError> => {
  const seen = new Set<object>()
  const length = MutableRef.make(0)
  const tooLarge = () => new JobPayloadCodecError({ reason })

  const emit = (text: string) =>
    Result.gen(function* () {
      const bytes = yield* reflect(() => encoder.encode(text))
      const total = MutableRef.updateAndGet(length, (n) => n + bytes.byteLength)
      yield* ensure(!(total > maximum), tooLarge)

      return text
    })

  const scalar = (value: boolean | number | string) =>
    encodeScalar(value).pipe(Result.mapError(invalid), Result.flatMap(emit))

  const quote = (text: string) =>
    Result.gen(function* () {
      yield* ensure(!(text.length > maximum), tooLarge)
      yield* ensure(validScalars(text))

      return yield* scalar(text)
    })

  const separator = (index: number) =>
    Boolean.match(index > 0, { onTrue: () => emit(","), onFalse: () => Result.succeed("") })

  const container = (item: object, depth: number): Result.Result<string, JobPayloadCodecError> =>
    Result.gen(function* () {
      yield* ensure(!seen.has(item))
      const { array, plain } = yield* classify(item)
      yield* ensure(plain)
      seen.add(item)
      const descriptors: PropertyDescriptorMap = yield* reflect(() => Object.getOwnPropertyDescriptors(item))
      const keys = Reflect.ownKeys(descriptors)
      const fields = Array.filter(keys, (key) => !(array && key === "length"))
      yield* ensure(Array.every(fields, (key) => validKey(descriptors, key)))

      const text = yield* Boolean.match(array, {
        onTrue: () =>
          Result.gen(function* () {
            yield* emit("[]")
            yield* checkSize(item, keys.length)

            // Bound iteration by own keys, even for sparse arrays with a huge length.
            const entries = yield* Result.all(
              Iterable.map(fields, (_, index) =>
                Result.gen(function* () {
                  yield* separator(index)
                  const key = String(index)
                  yield* ensure(Record.has(descriptors, key))

                  return yield* visit(descriptors[key]?.value, depth + 1)
                })
              )
            )

            return `[${Array.join(entries, ",")}]`
          }),
        onFalse: () =>
          Result.gen(function* () {
            yield* emit("{}")

            const sorted = Array.sort(
              Array.filter(fields, (key) => typeof key === "string"),
              Order.String
            )

            const entries = yield* Result.all(
              Iterable.map(sorted, (key, index) =>
                Result.gen(function* () {
                  yield* separator(index)
                  const name = yield* quote(key)
                  yield* emit(":")
                  const entry = yield* visit(descriptors[key]?.value, depth + 1)

                  return `${name}:${entry}`
                })
              )
            )

            return `{${Array.join(entries, ",")}}`
          })
      })

      seen.delete(item)

      return text
    })

  const visit = (item: unknown, depth: number): Result.Result<string, JobPayloadCodecError> =>
    Result.gen(function* () {
      yield* checkDepth(depth)

      return yield* Match.value(item).pipe(
        Match.when(null, () => emit("null")),
        Match.when(Match.boolean, scalar),
        Match.when(Match.string, quote),
        Match.when(Match.number, (n) => Result.flatMap(ensure(Number.isFinite(n)), () => scalar(n))),
        Match.when(isContainer, (obj) => container(obj, depth)),
        Match.orElse(() => Result.fail(invalid()))
      )
    })

  return visit(value, rootDepth)
}

export const canonicalBytes = (
  value: unknown,
  maximum: number,
  reason: "payload-too-large" | "projection-too-large",
  rootDepth = 0
) =>
  Effect.gen(function* () {
    const text = yield* Effect.fromResult(canonicalText(value, maximum, reason, rootDepth))
    const bytes = yield* Effect.try({ try: () => encoder.encode(text), catch: codecError })

    yield* Effect.fromResult(
      ensure(!(bytes.byteLength > maximum), () => new JobPayloadCodecError({ reason }))
    )

    return bytes
  })

export const bytesEqual = (left: Uint8Array, right: Uint8Array): boolean =>
  left.length === right.length && left.every((byte, index) => byte === right[index])

/** Detect cycles/depth before Schema traverses plain decoded containers, without
 * coercing domain objects (dates, etc.) whose encoded side is validated later. */
export const checkDecodedContainers = (value: unknown) =>
  Effect.suspend(() => {
    const seen = new Set<object>()

    const inspect = (
      item: object,
      array: boolean,
      depth: number
    ): Result.Result<void, JobPayloadCodecError> =>
      Result.gen(function* () {
        yield* ensure(!seen.has(item))
        seen.add(item)

        const descriptors: PropertyDescriptorMap = yield* reflect(() =>
          Object.getOwnPropertyDescriptors(item)
        )

        const keys = Reflect.ownKeys(descriptors)
        const fields = Array.filter(keys, (key) => !(array && key === "length"))

        yield* Boolean.match(array, {
          onTrue: () =>
            Result.gen(function* () {
              yield* checkSize(item, keys.length)
              yield* ensure(Array.every(fields, (_, index) => Record.has(descriptors, String(index))))
            }),
          onFalse: () => Result.succeed(undefined)
        })

        yield* Result.all(
          Iterable.map(fields, (key) =>
            Result.flatMap(ensure(validKey(descriptors, key)), () =>
              visit(descriptors[key]?.value, depth + 1)
            )
          )
        )

        seen.delete(item)
      })

    const visit = (item: unknown, depth: number): Result.Result<void, JobPayloadCodecError> =>
      Result.gen(function* () {
        yield* checkDepth(depth)
        yield* ensure(typeof item !== "number" || Number.isFinite(item))

        yield* Match.value(item).pipe(
          Match.when(isContainer, (obj) =>
            Result.flatMap(classify(obj), ({ plain, array }) =>
              Boolean.match(plain, {
                onTrue: () => inspect(obj, array, depth),
                onFalse: () => Result.succeed(undefined)
              })
            )
          ),
          Match.orElse(() => Result.succeed(undefined))
        )
      })

    return Effect.fromResult(visit(value, 0))
  })
