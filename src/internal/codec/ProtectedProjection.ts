import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Iterable from "effect/Iterable"
import * as Match from "effect/Match"
import * as MutableRef from "effect/MutableRef"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Record from "effect/Record"
import * as Schema from "effect/Schema"
import * as SchemaAST from "effect/SchemaAST"
import * as String from "effect/String"
import {
  JobPayloadCodecError,
  maximumJobPayloadSchemaPathBytes,
  maximumProtectedJobPayloadSubtrees
} from "./Artifact.js"
import { encryptionBoundary } from "./EncryptedBoundary.js"

const marked = (ast: SchemaAST.AST) => ast.annotations?.effectJobsProtectedPayload === true
const encoder = new TextEncoder()

const pointerChild = (path: string, key: string) =>
  `${path}/${String.replaceAll(String.replaceAll(key, "~", "~0"), "/", "~1")}`

// Internal array segment. A literal '~' in a field name is always escaped to '~0'.
const arrayChild = (path: string) => `${path}/~2`
const declarationPath = (path: string) => String.replaceAll(path, "/~2", "/0")

export interface PayloadSchemaIssue {
  readonly path: string
  readonly reason:
    | "invalid-ast"
    | "recursive-schema"
    | "unsupported-tuple"
    | "unsupported-index-signature"
    | "unsupported-property-key"
    | "unsupported-declaration"
    | "unsupported-protection-boundary"
    | "inconsistent-encryption-coverage"
    | "schema-path-too-long"
}

// Escape control/format characters and isolated surrogates for use in logs.
const escapeChar = (char: string) =>
  String.codePointAt(char, 0).pipe(
    Option.filter(() => /^[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\\]$/u.test(char)),
    Option.match({ onNone: () => char, onSome: (code) => `\\u{${code.toString(16)}}` })
  )

const schemaIssue = (path: string, reason: PayloadSchemaIssue["reason"]): PayloadSchemaIssue => {
  // Scan lazily so even a huge hostile property name costs only the diagnostic prefix.
  const chars = Iterable.append(declarationPath(path), undefined)

  const prefixes = Iterable.scan(chars, { text: "", bytes: 0, done: false }, (prefix, char) => {
    const safe = escapeChar(char ?? "")
    const bytes = prefix.bytes + encoder.encode(safe).byteLength
    const overflow = bytes > maximumJobPayloadSchemaPathBytes - 3
    const suffix = Boolean.match(overflow, { onTrue: () => "…", onFalse: () => safe })

    return { text: prefix.text + suffix, bytes, done: overflow || char === undefined }
  })

  return {
    path: Option.match(
      Iterable.findFirst(prefixes, (prefix) => prefix.done),
      { onNone: () => "", onSome: (prefix) => prefix.text }
    ),
    reason
  }
}

// Native AST reflection can throw on a foreign Schema. Keep the diagnostic
// declaration-only, including in that failure path.
const inspectSchema = <A>(path: string, read: () => A): Effect.Effect<A, PayloadSchemaIssue> =>
  Effect.try({ try: read, catch: () => schemaIssue(path, "invalid-ast") })

const requireSchema = (valid: boolean, path: string, reason: PayloadSchemaIssue["reason"]) =>
  Boolean.match(valid, {
    onTrue: () => Effect.void,
    onFalse: () => Effect.fail(schemaIssue(path, reason))
  })

type Child = (
  node: SchemaAST.AST,
  path: string,
  coverage?: Set<string>
) => Effect.Effect<void, PayloadSchemaIssue>

const inspectUnion = (union: SchemaAST.Union, path: string, child: Child, encryptedPaths: Set<string>) =>
  Effect.gen(function* () {
    const first = MutableRef.make<Set<string> | undefined>(undefined)

    yield* Effect.forEach(
      union.types,
      (member) =>
        Effect.gen(function* () {
          const coverage = new Set<string>()
          yield* child(member, path, coverage)
          const expected = MutableRef.get(first) ?? coverage

          yield* requireSchema(
            expected.size === coverage.size && !Iterable.some(expected, (key) => !coverage.has(key)),
            path,
            "inconsistent-encryption-coverage"
          )

          MutableRef.set(first, expected)
        }),
      { discard: true }
    )

    Iterable.forEach(MutableRef.get(first) ?? [], (key) => encryptedPaths.add(key))
  })

// Snapshot the declaration under inspectSchema before visiting any child.
const describe = (ast: SchemaAST.AST) =>
  Match.value(ast).pipe(
    Match.when(SchemaAST.isObjects, (node) => ({
      kind: "object" as const,
      fields: Array.map(node.propertySignatures, (field) => ({ name: field.name, type: field.type })),
      indexed: node.indexSignatures.length > 0
    })),
    Match.when(SchemaAST.isArrays, (node) => ({
      kind: "array" as const,
      item: Boolean.match(node.elements.length === 0 && node.rest.length === 1, {
        onTrue: () => node.rest[0],
        onFalse: () => undefined
      })
    })),
    Match.when(SchemaAST.isUnion, (union) => ({ kind: "union" as const, union })),
    Match.when(SchemaAST.isDeclaration, (node) => ({
      kind: "declaration" as const,
      parameters: node.typeParameters,
      encoded: node.encoding !== undefined
    })),
    Match.orElse(() => ({ kind: "leaf" as const }))
  )

const inspectChildren = (
  node: ReturnType<typeof describe>,
  path: string,
  child: Child,
  encryptedPaths: Set<string>,
  unions: Set<SchemaAST.Union>
) =>
  Match.value(node).pipe(
    Match.discriminator("kind")("leaf", () => Effect.void),
    Match.discriminator("kind")("object", ({ fields, indexed }) =>
      Effect.gen(function* () {
        yield* requireSchema(!indexed, path, "unsupported-index-signature")

        yield* Effect.forEach(
          fields,
          (field) =>
            Effect.succeed(field.name).pipe(
              Effect.filterOrFail(Predicate.isString, () => schemaIssue(path, "unsupported-property-key")),
              Effect.flatMap((name) => child(field.type, pointerChild(path, name)))
            ),
          { discard: true }
        )
      })
    ),
    Match.discriminator("kind")("array", ({ item }) =>
      Effect.succeed(item).pipe(
        Effect.filterOrFail(Predicate.isNotUndefined, () => schemaIssue(path, "unsupported-tuple")),
        Effect.flatMap((member) => child(member, arrayChild(path)))
      )
    ),
    Match.discriminator("kind")("union", ({ union }) => {
      unions.add(union)

      return inspectUnion(union, path, child, encryptedPaths)
    }),
    Match.discriminator("kind")("declaration", ({ encoded, parameters }) =>
      Effect.gen(function* () {
        yield* requireSchema(encoded, path, "unsupported-declaration")
        yield* Effect.forEach(parameters, (parameter) => child(parameter, path), { discard: true })
      })
    ),
    Match.exhaustive
  )

// Effect.gen defers each descent to the fiber. Sequential traversal keeps the
// ancestor set local to the current path and compares union members in order.
const inspectDeclaration = (
  ast: SchemaAST.AST,
  path: string,
  transformed: boolean,
  protectedParent: boolean,
  ancestors: Set<SchemaAST.AST>,
  encryptedPaths: Set<string>,
  unions: Set<SchemaAST.Union>
): Effect.Effect<void, PayloadSchemaIssue> =>
  Effect.gen(function* () {
    yield* requireSchema(
      !ancestors.has(ast) && !(yield* inspectSchema(path, () => SchemaAST.isSuspend(ast))),
      path,
      "recursive-schema"
    )

    const encryption = yield* inspectSchema(path, () => encryptionBoundary(ast))

    return yield* Boolean.match(encryption !== undefined, {
      onTrue: () =>
        Effect.gen(function* () {
          yield* requireSchema(
            encryption !== "composed" && !transformed && !protectedParent,
            path,
            "unsupported-protection-boundary"
          )

          encryptedPaths.add(path)
          const encoded = yield* inspectSchema(path, () => SchemaAST.toEncoded(ast))
          yield* inspectDeclaration(encoded, path, false, false, ancestors, encryptedPaths, unions)
        }),
      onFalse: () =>
        Effect.gen(function* () {
          const boundary = transformed || (yield* inspectSchema(path, () => ast.encoding !== undefined))
          const protectedHere = yield* inspectSchema(path, () => marked(ast))

          yield* requireSchema(
            !protectedHere || (!boundary && !protectedParent),
            path,
            "unsupported-protection-boundary"
          )

          ancestors.add(ast)

          const child: Child = (node, at, coverage = encryptedPaths) =>
            inspectDeclaration(
              node,
              at,
              boundary,
              protectedParent || protectedHere,
              ancestors,
              coverage,
              unions
            )

          const node = yield* inspectSchema(path, () => describe(ast))
          yield* inspectChildren(node, path, child, encryptedPaths, unions)
          const links = yield* inspectSchema(path, () => Array.map(ast.encoding ?? [], (link) => link.to))
          yield* Effect.forEach(links, (link) => child(link, path), { discard: true })
          ancestors.delete(ast)
        })
    })
  })

const staticChildren = (ast: SchemaAST.AST, path: string): ReadonlyArray<readonly [SchemaAST.AST, string]> =>
  Match.value(ast).pipe(
    Match.when(marked, () => []),
    Match.when(SchemaAST.isObjects, (node) =>
      Array.flatMap(node.propertySignatures, (field) =>
        Option.match(Option.filter(Option.some(field.name), Predicate.isString), {
          onSome: (name) => [[field.type, pointerChild(path, name)] as const],
          onNone: () => []
        })
      )
    ),
    Match.when(SchemaAST.isArrays, (node) =>
      Option.match(Option.fromUndefinedOr(node.rest[0]), {
        onSome: (item) => [[item, arrayChild(path)] as const],
        onNone: () => []
      })
    ),
    Match.when(SchemaAST.isUnion, (node) => Array.map(node.types, (member) => [member, path] as const)),
    Match.orElse(() => [])
  )

// Follow the same paths as runtime projection. A one-digit array index is the
// shortest possible segment. Runtime still checks each actual index it visits.
const checkStaticPaths = (ast: SchemaAST.AST, path: string): Effect.Effect<void, PayloadSchemaIssue> =>
  Effect.gen(function* () {
    yield* requireSchema(
      encoder.encode(declarationPath(path)).byteLength <= maximumJobPayloadSchemaPathBytes,
      path,
      "schema-path-too-long"
    )

    const children = yield* inspectSchema(path, () => staticChildren(ast, path))
    yield* Effect.forEach(children, ([node, at]) => checkStaticPaths(node, at), { discard: true })
  })

const containsNode = (ast: SchemaAST.AST, predicate: (node: SchemaAST.AST) => boolean): boolean =>
  predicate(ast) ||
  (SchemaAST.isUnion(ast) && Array.some(ast.types, (member) => containsNode(member, predicate))) ||
  (SchemaAST.isObjects(ast) &&
    Array.some(ast.propertySignatures, (field) => containsNode(field.type, predicate))) ||
  (SchemaAST.isArrays(ast) && Array.some(ast.rest, (member) => containsNode(member, predicate)))

export const prepareProjection = (schema: Schema.Top) =>
  Effect.gen(function* () {
    const ast = yield* inspectSchema("", () => schema.ast)
    const unions = new Set<SchemaAST.Union>()
    yield* inspectDeclaration(ast, "", false, false, new Set(), new Set(), unions)
    const encoded = yield* inspectSchema("", () => SchemaAST.toEncoded(ast))
    yield* inspectDeclaration(encoded, "", false, false, new Set(), new Set(), unions)
    const decoded = yield* inspectSchema("", () => SchemaAST.toType(ast))
    yield* checkStaticPaths(decoded, "")

    yield* Boolean.match(encoded !== decoded, {
      onTrue: () => checkStaticPaths(encoded, ""),
      onFalse: () => Effect.void
    })

    // Only check ambiguity when an encoding can change branch selection.
    const checkedUnions = yield* inspectSchema(
      "",
      () =>
        new Set(
          Iterable.flatMap(unions, (union) =>
            Option.some(SchemaAST.toEncoded(union)).pipe(
              Option.filter(SchemaAST.isUnion),
              Option.filter(
                (candidate) =>
                  containsNode(union, (node) => node.encoding !== undefined) &&
                  containsNode(candidate, marked)
              ),
              Option.toArray
            )
          )
        )
    )

    return { ast: encoded, checkedUnions }
  })

const invalidSchema = () => new JobPayloadCodecError({ reason: "invalid-schema" })

const inspect = <A>(read: () => A): Effect.Effect<A, JobPayloadCodecError> =>
  Effect.try({
    try: read,
    catch: (error) =>
      Match.value(error).pipe(
        Match.when(Match.instanceOf(JobPayloadCodecError), (error) => error),
        Match.orElse(invalidSchema)
      )
  })

const ensure = (valid: boolean, reason: JobPayloadCodecError["reason"]) =>
  Boolean.match(valid, {
    onTrue: () => Effect.void,
    onFalse: () => Effect.fail(new JobPayloadCodecError({ reason }))
  })

const checkPlain = (item: object) =>
  inspect(
    () => Object.getPrototypeOf(item) === Object.prototype || Object.getPrototypeOf(item) === null
  ).pipe(Effect.flatMap((plain) => ensure(plain, "invalid-json-value")))

const fingerprintOf = Effect.fnUntraced(function* (item: unknown) {
  const object = yield* inspect(
    () =>
      item !== null &&
      typeof item === "object" &&
      !Array.isArray(item) &&
      // oxlint-disable-next-line effecttsgo/prefer-effect-record -- An untrusted object has no record keys until this own-property check succeeds.
      Object.hasOwn(item, "fingerprint") &&
      item
  ).pipe(
    Effect.filterOrFail(
      (value) => value !== false,
      () => new JobPayloadCodecError({ reason: "invalid-protected-value" })
    )
  )

  const fingerprint = yield* inspect(() => Object.getOwnPropertyDescriptor(object, "fingerprint"))
  yield* checkPlain(object)

  // A stateful foreign proxy can invalidate its earlier own-field claim.
  const descriptor = yield* Effect.filterOrFail(
    Effect.succeed(fingerprint),
    Predicate.isNotUndefined,
    invalidSchema
  )

  yield* ensure(descriptor.enumerable === true && "value" in descriptor, "invalid-json-value")
  const value: unknown = descriptor.value

  return value
})

const accepts = Effect.fnUntraced(function* (member: SchemaAST.AST, item: unknown) {
  const decode = yield* inspect(() =>
    Schema.decodeUnknownEffect(Schema.make<Schema.Codec<unknown>>(member), { onExcessProperty: "error" })
  )

  const exit = yield* Effect.exit(Effect.suspend(() => decode(item)))

  return yield* Exit.match(exit, {
    onSuccess: () => Effect.succeed(true),
    // Only ordinary Schema failures are evidence against this variant.
    onFailure: (cause) =>
      Boolean.match(cause.reasons.length > 0 && Array.every(cause.reasons, Cause.isFailReason), {
        onTrue: () => Effect.succeed(false),
        onFalse: () => Effect.failCause(Cause.map(cause, invalidSchema))
      })
  })
})

type Fields = ReadonlyArray<readonly [string, unknown]>
type Candidate = { readonly data: unknown; readonly fields: Fields }
type Visit = (
  node: SchemaAST.AST | undefined,
  item: unknown,
  path: string
) => Effect.Effect<unknown, JobPayloadCodecError>

const projectArray = Effect.fnUntraced(function* (
  node: SchemaAST.Arrays,
  array: ReadonlyArray<unknown>,
  path: string,
  visit: Visit
) {
  const size = yield* inspect(() => array.length)

  const projected = yield* inspect(() => {
    const output: Array<unknown> = []
    // oxlint-disable-next-line effect-jobs/no-mutation -- Native length assignment validates proxy lengths and preserves trailing holes.
    output.length = size

    return output
  })

  const cursor = MutableRef.make(0)

  yield* Effect.whileLoop({
    while: () => MutableRef.get(cursor) < size,
    body: () =>
      Effect.gen(function* () {
        const index = MutableRef.get(cursor)
        const present = yield* inspect(() => index in array)

        yield* Effect.when(
          Effect.gen(function* () {
            const entry = yield* inspect(() => array[index])
            const member = yield* inspect(() => node.rest[0])
            // oxlint-disable-next-line effect-jobs/no-mutation -- Fill only present indices in linear time without materializing sparse holes.
            projected[index] = yield* visit(member, entry, `${path}/${index}`)
          }),
          Effect.succeed(present)
        )
      }),
    step: () => MutableRef.getAndIncrement(cursor)
  })

  return projected
})

const projectObject = Effect.fnUntraced(function* (
  node: SchemaAST.Objects,
  item: object,
  path: string,
  visit: Visit
) {
  yield* checkPlain(item)

  const entries: Array<[string, unknown]> = yield* inspect(() => {
    // oxlint-disable-next-line effecttsgo/prefer-effect-record -- Native entries rechecks enumerability after each getter or proxy trap.
    return Object.entries(item)
  })

  const projected = yield* Effect.forEach(entries, ([key, value]) =>
    Effect.gen(function* () {
      const property = yield* inspect(() =>
        Array.findFirst(node.propertySignatures, (field) => field.name === key)
      )

      const data = yield* Option.match(property, {
        onNone: () => Effect.succeed(value),
        onSome: (field) => visit(field.type, value, pointerChild(path, key))
      })

      return [key, data] as const
    })
  )

  return Record.fromEntries(projected)
})

export const project = (ast: SchemaAST.AST, value: unknown, checkedUnions?: ReadonlySet<SchemaAST.Union>) =>
  Effect.suspend(() => {
    const fields = MutableRef.make<Fields>([])

    const protect = Effect.fnUntraced(function* (item: unknown, path: string) {
      yield* ensure(
        MutableRef.get(fields).length < maximumProtectedJobPayloadSubtrees,
        "too-many-protected-subtrees"
      )

      const fingerprint = yield* fingerprintOf(item)
      MutableRef.update(fields, (current) => Array.append(current, [path, fingerprint] as const))

      return null
    })

    const compareMembers = Effect.fnUntraced(function* (
      members: ReadonlyArray<SchemaAST.AST>,
      item: unknown,
      path: string
    ) {
      const enclosing = MutableRef.get(fields)

      const selected = yield* Effect.reduce(
        members,
        () => Option.none<Candidate>(),
        (first, member) =>
          Effect.gen(function* () {
            const accepted = yield* accepts(member, item)

            return yield* Boolean.match(accepted, {
              onFalse: () => Effect.succeed(first),
              onTrue: () =>
                Effect.gen(function* () {
                  // Candidate projections start with the same enclosing fields.
                  MutableRef.set(fields, enclosing)
                  const data = yield* visit(member, item, path)
                  const candidate = { data, fields: MutableRef.get(fields) }
                  const expected = Option.getOrElse(first, () => candidate)

                  // Agreement on paths fixes which fingerprints and public data enter the projection.
                  yield* ensure(
                    expected.fields.length === candidate.fields.length &&
                      Array.every(
                        expected.fields,
                        (field, index) => field[0] === candidate.fields[index]?.[0]
                      ),
                    "invalid-schema"
                  )

                  return Option.some(expected)
                })
            })
          })
      )

      const winner = yield* Effect.fromOption(selected, invalidSchema)
      MutableRef.set(fields, winner.fields)

      return winner.data
    })

    const projectUnion = (
      node: SchemaAST.Union,
      members: ReadonlyArray<SchemaAST.AST>,
      item: unknown,
      path: string
    ) =>
      Boolean.match(checkedUnions?.has(node) === true, {
        onTrue: () => compareMembers(members, item, path),
        onFalse: () =>
          Effect.flatMap(
            Effect.findFirst(members, (member) => accepts(member, item)),
            Option.match({
              onNone: () => Effect.fail(invalidSchema()),
              onSome: (member: SchemaAST.AST) => visit(member, item, path)
            })
          )
      })

    // Compile the branch dispatch once per projection, outside the per-value loop.
    const dispatch = Match.type<SchemaAST.AST>().pipe(
      Match.when(marked, () => protect),
      Match.when(SchemaAST.isUnion, (union) => (item: unknown, path: string) => {
        const members = [...union.types]

        return Effect.suspend(() => projectUnion(union, members, item, path))
      }),
      Match.when(
        SchemaAST.isArrays,
        (arrays) => (item: unknown, path: string) =>
          Option.match(
            Option.filter(Option.some(item), (value): value is ReadonlyArray<unknown> =>
              Array.isArray(value)
            ),
            {
              onSome: (array) => projectArray(arrays, array, path, visit),
              onNone: () => Effect.succeed(item)
            }
          )
      ),
      Match.when(
        SchemaAST.isObjects,
        (objects) => (item: unknown, path: string) =>
          Option.match(
            Option.filter(
              Option.some(item),
              (value): value is object => value !== null && typeof value === "object"
            ),
            {
              onSome: (object) => projectObject(objects, object, path, visit),
              onNone: () => Effect.succeed(item)
            }
          )
      ),
      Match.orElse(() => (item: unknown) => Effect.succeed(item))
    )

    const visit: Visit = Effect.fnUntraced(function* (
      input: SchemaAST.AST | undefined,
      item: unknown,
      path: string
    ): Effect.fn.Return<unknown, JobPayloadCodecError> {
      const length = yield* inspect(() => encoder.encode(path).byteLength)
      yield* ensure(length <= maximumJobPayloadSchemaPathBytes, "schema-path-too-long")
      const node = yield* Effect.filterOrFail(Effect.succeed(input), Predicate.isNotUndefined, invalidSchema)

      const run = yield* inspect(() => dispatch(node)(item, path))

      return yield* run
    })

    return Effect.map(visit(ast, value, ""), (data) => ({
      data,
      protected: Record.fromEntries(MutableRef.get(fields))
    }))
  })
