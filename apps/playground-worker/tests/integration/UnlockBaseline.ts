import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import * as Schema from "effect/Schema"

const head = "a5e7522e54a323c4342cd790c744ad89d7917c19"

const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      baseline: Schema.Struct({
        head: Schema.Literal(head),
        workerSha256: Schema.String,
        clientSha256: Schema.String,
        twoHexFieldsAnd123Rejected: Schema.Literal(true)
      })
    })
  )
)

// This checkout predates the split between the website and playground assets.
export const artifacts = (root: string) => {
  const hash = (path: string) =>
    createHash("sha256")
      .update(readFileSync(resolve(root, path)))
      .digest("hex")

  return {
    head,
    workerSha256: hash("apps/playground-worker/dist/Worker.js"),
    clientSha256: hash("apps/website/dist/Client.js")
  }
}

export const verify = (root: string, receipt: string) => {
  const { baseline } = decode(receipt)
  assert.deepEqual(baseline, { ...artifacts(root), twoHexFieldsAnd123Rejected: true })

  return baseline
}
