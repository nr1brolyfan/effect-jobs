import { Data, Effect, Schema } from "effect"
import type { JobDefinition } from "../../Job.js"
import { JobPayloadCodecError } from "../../JobContract.js"
import type { EncodedJobPayload } from "../../JobContract.js"
import type { FailureCode } from "../../JobFailure.js"
import type { JobId } from "../../JobId.js"
import { decodeJobPayload, encodeJobPayload } from "../../JobPayloadCodec.js"

export const maximumResultBytes = 8 * 1024
export const maximumResultPage = 16

const Bytes = Schema.declare((value): value is Uint8Array => value instanceof Uint8Array)
export const ResultArtifact = Schema.Struct({
  formatVersion: Schema.Literal(1),
  payloadBytes: Bytes,
  semanticProjectionBytes: Bytes
}).pipe(
  Schema.check(
    Schema.makeFilter(
      (value) =>
        value.payloadBytes.byteLength > 0 &&
        value.semanticProjectionBytes.byteLength > 0 &&
        value.payloadBytes.byteLength + value.semanticProjectionBytes.byteLength <=
          maximumResultBytes
    )
  )
)

export const encodeResult = <S extends Schema.Top>(schema: S, value: S["Type"]) =>
  encodeJobPayload(schema, value).pipe(
    Effect.filterOrElse(Schema.is(ResultArtifact), () =>
      Effect.fail(new JobPayloadCodecError({ reason: "payload-too-large" }))
    )
  )

export class FlowResultReadError extends Data.TaggedError("FlowResultReadError")<{
  readonly reason: "unavailable" | "invalid-request" | "invalid-artifact"
}> {}

export interface RawResult {
  readonly childJobId: JobId
  readonly key: string
  readonly ordinal: number
  readonly outcome: "Completed" | "Dead" | "Isolated" | "Cancelled"
  readonly failureCode: FailureCode | null
  readonly encoded: EncodedJobPayload | null
}
export interface RawRequest {
  readonly child: string
  readonly after: number
  readonly limit: number
}
export interface RawPage {
  readonly rows: ReadonlyArray<RawResult>
  readonly more: boolean
}

const CursorTypeId: unique symbol = Symbol("effect-jobs/flow/ResultCursor")
interface Cursor {
  readonly [CursorTypeId]: typeof CursorTypeId
}
const decodePageRequest = Schema.decodeUnknownEffect(
  Schema.Struct({
    child: Schema.String,
    limit: Schema.Int.pipe(
      Schema.check(Schema.isBetween({ minimum: 1, maximum: maximumResultPage })),
      Schema.optional
    ),
    cursor: Schema.ObjectKeyword.pipe(Schema.optional),
    result: Schema.Never.pipe(Schema.optionalKey)
  })
)

type ResultSchema = Schema.Top | undefined
type Value<S extends ResultSchema> =
  | NonNullable<S>["Type"]
  | (undefined extends S ? undefined : never)
type Outcome<A> = Data.TaggedEnum<{
  Completed: { readonly childJobId: JobId; readonly key: string; readonly result: A }
  Failed: {
    readonly childJobId: JobId
    readonly key: string
    readonly state: "Dead" | "Isolated"
    readonly failureCode: FailureCode | null
  }
  Cancelled: { readonly childJobId: JobId; readonly key: string }
}>
const Outcome = <A>() => Data.taggedEnum<Outcome<A>>()

export interface ResultsReader {
  readonly page: <S extends ResultSchema>(request: {
    readonly child: string
    readonly result: S
    readonly limit: number
    readonly cursor?: object
  }) => Effect.Effect<
    {
      readonly entries: ReadonlyArray<Outcome<Value<S>>>
      readonly next: Cursor | undefined
    },
    FlowResultReadError | JobPayloadCodecError,
    NonNullable<S>["DecodingServices"]
  >
}

type ResultBindings = Readonly<
  Record<string, { readonly job: JobDefinition; readonly result?: Schema.Top }>
>
type SchemaFor<C extends ResultBindings, K extends keyof C> = K extends keyof C
  ? "result" extends keyof C[K]
    ? Extract<C[K]["result"], ResultSchema>
    : undefined
  : never

export interface BoundResults<C extends ResultBindings> {
  readonly page: <const K extends keyof C & string>(request: {
    readonly child: K
    readonly limit?: number
    readonly cursor?: Cursor
  }) => Effect.Effect<
    {
      readonly entries: ReadonlyArray<Outcome<Value<SchemaFor<C, K>>>>
      readonly next: Cursor | undefined
    },
    FlowResultReadError | JobPayloadCodecError,
    NonNullable<SchemaFor<C, K>>["DecodingServices"]
  >
}

/** Use the validated child contract to choose the decoder. Never forward a
 * decoder or arbitrary fields from the caller to the raw reader. */
export const bindResults = <const C extends ResultBindings>(
  children: C,
  reader: ResultsReader
): BoundResults<C> => {
  const page: BoundResults<C>["page"] = (request) =>
    Effect.gen(function* () {
      const input = yield* decodePageRequest(request).pipe(
        Effect.mapError(() => new FlowResultReadError({ reason: "invalid-request" }))
      )
      const child = children[input.child]
      if (child === undefined || !Object.hasOwn(children, input.child)) {
        return yield* new FlowResultReadError({ reason: "invalid-request" })
      }
      // SchemaFor only removes the optional constraint field for an alias without it.
      const result = child.result as SchemaFor<C, typeof request.child>
      return yield* reader.page({
        child: input.child,
        result,
        limit: input.limit ?? maximumResultPage,
        ...(input.cursor === undefined ? {} : { cursor: input.cursor })
      })
    })
  return { page }
}

/** One reader per collect invocation. A continuation cannot be used with another
 * root, or with another alias on the same invocation. */
export const makeReader = (
  read: (request: RawRequest) => Effect.Effect<RawPage, FlowResultReadError>
): ResultsReader => {
  const cursors = new WeakMap<
    object,
    { readonly child: string; readonly ordinal: number }
  >()
  const page: ResultsReader["page"] = (request) =>
    Effect.gen(function* () {
      const child = request.child
      const from = request.cursor === undefined ? undefined : cursors.get(request.cursor)
      if (request.cursor !== undefined && from?.child !== child) {
        return yield* new FlowResultReadError({ reason: "invalid-request" })
      }
      const schema = request.result
      const raw = yield* read({ child, after: from?.ordinal ?? -1, limit: request.limit })
      const entries = yield* Effect.forEach(raw.rows, (row) =>
        Effect.gen(function* () {
          type A = Value<typeof schema>
          const outcomes = Outcome<A>()
          const identity = { childJobId: row.childJobId, key: row.key }
          if (row.outcome === "Cancelled") {
            return outcomes.Cancelled(identity)
          }
          if (row.outcome !== "Completed") {
            return outcomes.Failed({
              ...identity,
              state: row.outcome,
              failureCode: row.failureCode
            })
          }
          if ((schema === undefined) !== (row.encoded === null)) {
            return yield* new FlowResultReadError({ reason: "invalid-artifact" })
          }
          // The paired guard above enforces the generic resultless/result-bearing contract.
          const result =
            schema !== undefined && row.encoded !== null
              ? yield* decodeJobPayload(schema, row.encoded)
              : undefined
          return outcomes.Completed({ ...identity, result: result as A })
        })
      )
      const last = raw.rows.at(-1)
      if (!raw.more || last === undefined) {
        return { entries, next: undefined }
      }
      const next = Object.freeze<Cursor>({ [CursorTypeId]: CursorTypeId })
      cursors.set(next, { child, ordinal: last.ordinal })
      return { entries, next }
    })
  return { page }
}
