/**
 * Marks already-protected payload subtrees for semantic comparison; performs no encryption.
 */
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Cause from "effect/Cause"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Iterable from "effect/Iterable"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as SchemaAST from "effect/SchemaAST"
import * as SchemaGetter from "effect/SchemaGetter"
import * as SchemaIssue from "effect/SchemaIssue"
import { encryptionBoundary, registerEncryption } from "./internal/codec/EncryptedBoundary.ts"

/**
 * Marks an application-owned, already-protected JSON representation. Requires an
 * own fingerprint in the encoded value. This neither proves protection nor seals
 * or opens data. Encryption and stable fingerprint keys remain application-owned.
 * The schema may describe any JSON fingerprint; no envelope shape or crypto key
 * manager is imposed. Unsupported protected mappings fail when the codec runs.
 *
 * @example
 * ```ts
 * import * as Schema from "effect/Schema"
 * import { Payload } from "effect-jobs"
 *
 * // Supply actual app-sealed envelopes and keyed fingerprints when producing jobs.
 * const protectedValue = Payload.protected(Schema.Struct({
 *   envelope: Schema.String,
 *   fingerprint: Schema.String
 * }))
 * ```
 *
 * @category schemas
 */
const protectedPayload = <S extends Schema.Top>(schema: S): S["Rebuild"] => {
  const ast = schema.ast

  return Boolean.match(ast.checks === undefined, {
    onTrue: () => schema.annotate({ effectJobsProtectedPayload: true }),
    onFalse: () => {
      // Effect annotates the last check on checked nodes. A protection marker
      // belongs to the node and must survive projection to the encoded AST.
      const copy = {}
      Object.setPrototypeOf(copy, Reflect.getPrototypeOf(ast))

      return schema.rebuild(
        Object.assign(copy, ast, {
          annotations: { ...ast.annotations, effectJobsProtectedPayload: true }
        })
      )
    }
  })
}

export { protectedPayload as protected }

declare module "effect/Schema" {
  namespace Annotations {
    interface Annotations {
      readonly effectJobsProtectedPayload?: true | undefined
    }
  }
}

/** Bounded codec failure. Provider details, plaintext and keys must stay private.
 * @category errors
 */
export class JobEncryptionError extends Data.TaggedError("JobEncryptionError")<{}> {}

/** Application codec over the domain's encoded representation. The envelope must
 * be an identity JSON schema with an own fingerprint field. Seal/open resolve
 * application services lazily; keys are validated by application Layers at startup.
 * Fingerprints must use stable keyed semantics independent of encryption randomness.
 * No cryptographic implementation or authenticated context binding is supplied.
 * @category models
 */
export interface EncryptionCodec<Encoded, Envelope extends Schema.Codec<unknown>, RE = never, RD = never> {
  readonly envelope: Envelope
  readonly seal: (value: Encoded) => Effect.Effect<Envelope["Type"], JobEncryptionError, RE>
  readonly open: (value: Envelope["Type"]) => Effect.Effect<Encoded, JobEncryptionError, RD>
}

/** Actionable unsupported schema configuration, without domain values.
 * @category errors
 */
export class InvalidEncryptedSchema extends Data.TaggedError("InvalidEncryptedSchema")<{
  readonly reason: "nested-encryption" | "recursive-schema" | "invalid-envelope"
}> {}

// Defer each descent to the fiber so deeply nested declarations stay stack-safe.
const checkSchema = (valid: boolean, reason: InvalidEncryptedSchema["reason"]) =>
  Boolean.match(valid, {
    onTrue: () => Effect.void,
    onFalse: () => Effect.fail(new InvalidEncryptedSchema({ reason }))
  })

const domainChildren = (ast: SchemaAST.AST): Iterable<SchemaAST.AST> =>
  Match.value(ast).pipe(
    Match.when(SchemaAST.isObjects, (node) =>
      Iterable.appendAll(
        Iterable.map(node.propertySignatures, (property) => property.type),
        Iterable.flatMap(node.indexSignatures, (index) => [index.parameter, index.type])
      )
    ),
    Match.when(SchemaAST.isArrays, (node) => Iterable.appendAll(node.elements, node.rest)),
    Match.when(SchemaAST.isUnion, (node) => node.types),
    Match.when(SchemaAST.isDeclaration, (node) => node.typeParameters),
    Match.orElse(() => [])
  )

const inspectDomain = (
  ast: SchemaAST.AST,
  ancestors = new Set<SchemaAST.AST>()
): Effect.Effect<void, InvalidEncryptedSchema> =>
  Effect.gen(function* () {
    yield* checkSchema(
      encryptionBoundary(ast) === undefined && !ast.annotations?.effectJobsProtectedPayload,
      "nested-encryption"
    )

    yield* checkSchema(!ancestors.has(ast) && !SchemaAST.isSuspend(ast), "recursive-schema")
    ancestors.add(ast)
    const inspect = (child: SchemaAST.AST) => inspectDomain(child, ancestors)
    yield* Effect.forEach(domainChildren(ast), inspect, { discard: true })
    yield* Effect.forEach(ast.encoding ?? [], (link) => inspect(link.to), { discard: true })
    ancestors.delete(ast)
  })

const invalidEnvelope = () => new InvalidEncryptedSchema({ reason: "invalid-envelope" })

// Validate every member, even when another member determines JSON feasibility.
const inspectEnvelope = (ast: SchemaAST.AST): Effect.Effect<boolean, InvalidEncryptedSchema> =>
  Effect.gen(function* () {
    yield* checkSchema(ast.encoding === undefined && !SchemaAST.isDeclaration(ast), "invalid-envelope")

    return yield* Match.value(ast).pipe(
      Match.when(SchemaAST.isObjects, (node) =>
        Effect.gen(function* () {
          yield* checkSchema(node.indexSignatures.length === 0, "invalid-envelope")

          const fields = yield* Effect.forEach(node.propertySignatures, (property) =>
            Effect.map(
              inspectEnvelope(property.type),
              (possible) =>
                SchemaAST.isOptional(property.type) || (typeof property.name !== "symbol" && possible)
            )
          )

          return Array.every(fields, (field) => field)
        })
      ),
      Match.when(SchemaAST.isArrays, (node) =>
        Effect.gen(function* () {
          yield* checkSchema(node.elements.length === 0 && node.rest.length === 1, "invalid-envelope")

          const item = yield* Effect.fromOption(Option.fromUndefinedOr(node.rest[0]), invalidEnvelope)
          yield* inspectEnvelope(item)

          // The empty array is JSON even if its item type has no JSON values.
          return true
        })
      ),
      Match.when(SchemaAST.isUnion, (node) =>
        Effect.map(Effect.forEach(node.types, inspectEnvelope), (members) =>
          Array.some(members, (member) => member)
        )
      ),
      Match.orElse(() =>
        Effect.succeed(
          !(
            SchemaAST.isBigInt(ast) ||
            SchemaAST.isSymbol(ast) ||
            SchemaAST.isUniqueSymbol(ast) ||
            SchemaAST.isUndefined(ast) ||
            SchemaAST.isVoid(ast) ||
            SchemaAST.isNever(ast) ||
            (SchemaAST.isLiteral(ast) && typeof ast.literal === "bigint")
          )
        )
      )
    )
  })

/** Bind a decoded domain Schema to an app-owned encrypted JSON envelope.
 * Domain encoding/validation precedes seal; open precedes domain decoding/validation.
 * Supports independent fields, structs, arrays, optionals and unions. Job setup
 * requires equal encryption coverage across branches of any enclosing union.
 * Setup is lazy and fails with InvalidEncryptedSchema in the Effect error channel.
 * Each execution snapshots schema, envelope and codec methods into a fresh Schema.
 * Encrypted-within-encrypted and recursive domain schemas fail during setup.
 * All encrypted fields are opened before the handler; this is not selective access.
 * Malformed envelopes/domain data follow the existing bounded artifact decode path.
 * Defects and interruption are not converted to codec failures. No remote key retry
 * contract is added; configured keys must be validated before worker startup.
 * @category schemas
 */
export const encrypted = <S extends Schema.Top, Envelope extends Schema.Codec<unknown>, RE, RD>(options: {
  readonly schema: S
  readonly codec: EncryptionCodec<S["Encoded"], Envelope, RE, RD>
}): Effect.Effect<
  Schema.Codec<S["Type"], Envelope["Encoded"], S["DecodingServices"] | RD, S["EncodingServices"] | RE>,
  InvalidEncryptedSchema
> =>
  Effect.gen(function* () {
    const { schema, codec } = options
    const { envelope, seal, open } = codec

    yield* inspectDomain(schema.ast)
    yield* inspectDomain(envelope.ast)
    const envelopeAst = envelope.ast
    const mayEncodeJson = yield* inspectEnvelope(envelopeAst)

    yield* checkSchema(
      mayEncodeJson &&
        SchemaAST.isObjects(envelopeAst) &&
        Array.some(
          envelopeAst.propertySignatures,
          (p) => p.name === "fingerprint" && p.type.context?.isOptional !== true
        ),
      "invalid-envelope"
    )

    // No typed provider details are retained in Schema issues. Defects/interruption
    // remain in the complete Cause; pinned Effect.mapError drops mixed reasons.
    const issue = () => new SchemaIssue.Forbidden({ message: "payload encryption failed" })

    const result = protectedPayload(envelope).pipe(
      Schema.decodeTo(schema, {
        decode: SchemaGetter.transformEffect((value) =>
          open
            .call(codec, value)
            .pipe(Effect.catchCause((cause) => Effect.failCause(Cause.map(cause, issue))))
        ),
        encode: SchemaGetter.transformEffect((value) =>
          seal
            .call(codec, value)
            .pipe(Effect.catchCause((cause) => Effect.failCause(Cause.map(cause, issue))))
        )
      })
    )

    const encoding = yield* Effect.fromOption(Option.fromUndefinedOr(result.ast.encoding), invalidEnvelope)

    registerEncryption(encoding)

    return result
  })
