import { Array, SchemaAST } from "effect"

// The terminal transformation identifies the helper, but only its registered
// chain may cross the protected boundary. Earlier links belong to the domain codec.
const encodings = new WeakMap<SchemaAST.Link["transformation"], SchemaAST.Encoding>()

export const registerEncryption = (encoding: SchemaAST.Encoding): void => {
  encodings.set(Array.lastNonEmpty(encoding).transformation, encoding)
}

export const encryptionBoundary = (ast: SchemaAST.AST) => {
  const encoding = ast.encoding

  if (encoding === undefined) {
    return undefined
  }

  const lastIndex = encoding.length - 1
  const last = Array.lastNonEmpty(encoding)
  const registered = encodings.get(last.transformation)

  if (registered === undefined) {
    return encoding.some((link) => encodings.has(link.transformation)) ? "composed" : undefined
  }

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

  return encoding.length === registered.length &&
    envelope.encoding === undefined &&
    sameEnvelope &&
    encoding.every((link, index) => index === lastIndex || link === registered[index])
    ? "registered"
    : "composed"
}
