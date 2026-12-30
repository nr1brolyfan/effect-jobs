import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Option from "effect/Option"
import * as SchemaAST from "effect/SchemaAST"

// The terminal transformation identifies the helper, but only its registered
// chain may cross the protected boundary. Earlier links belong to the domain codec.
const encodings = new WeakMap<SchemaAST.Link["transformation"], SchemaAST.Encoding>()

export const registerEncryption = (encoding: SchemaAST.Encoding): void => {
  encodings.set(Array.lastNonEmpty(encoding).transformation, encoding)
}

export const encryptionBoundary = (ast: SchemaAST.AST): "registered" | "composed" | undefined =>
  Option.match(Option.fromUndefinedOr(ast.encoding), {
    onNone: () => undefined,
    onSome: (encoding) => {
      const last = Array.lastNonEmpty(encoding)

      return Option.match(Option.fromUndefinedOr(encodings.get(last.transformation)), {
        onNone: () =>
          Boolean.match(
            Array.some(encoding, (link) => encodings.has(link.transformation)),
            { onTrue: () => "composed" as const, onFalse: () => undefined }
          ),
        onSome: (registered) => {
          const expected = Array.lastNonEmpty(registered).to
          const envelope = last.to

          // Field modifiers can rebuild the terminal link with a different context.
          const sameEnvelope =
            envelope === expected ||
            (SchemaAST.isObjects(envelope) &&
              SchemaAST.isObjects(expected) &&
              envelope.propertySignatures === expected.propertySignatures &&
              envelope.indexSignatures === expected.indexSignatures &&
              envelope.annotations === expected.annotations &&
              envelope.checks === expected.checks &&
              envelope.encodingChecks === expected.encodingChecks)

          return Boolean.match(
            encoding.length === registered.length &&
              envelope.encoding === undefined &&
              sameEnvelope &&
              Array.every(
                encoding,
                (link, index) => index === encoding.length - 1 || link === registered[index]
              ),
            { onTrue: () => "registered" as const, onFalse: () => "composed" as const }
          )
        }
      })
    }
  })
