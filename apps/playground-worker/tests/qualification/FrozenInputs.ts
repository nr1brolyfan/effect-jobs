// Qualification provenance describes actual uncommitted bytes, never the index tree.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"
import * as Schema from "effect/Schema"

const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex")

const decodeBaseline = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        path: Schema.NonEmptyString,
        sha256: Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-f0-9]{64}$/)))
      })
    )
  )
)

export const freezeInputs = (root: string, paths: readonly string[]) => {
  const files: string[] = execFileSync(
    "git",
    ["ls-files", "-z", "-co", "--exclude-standard", "--", ...paths],
    {
      cwd: root,
      timeout: 60000,
      encoding: "utf8"
    }
  )
    .split("\0")
    .filter(Boolean)

  const inputs = Object.fromEntries(
    [...new Set(files)]
      .filter((path) => fs.existsSync(join(root, path)))
      .sort()
      .map((path) => [path, sha256(fs.readFileSync(join(root, path)))])
  )

  const baselinePath = process.env.QUALIFICATION_BASELINE_MANIFEST
  const bytes = baselinePath ? fs.readFileSync(baselinePath) : undefined
  const baseline = bytes ? decodeBaseline(bytes.toString("utf8")) : []
  const baselineFiles = new Map(baseline.map((file) => [file.path, file.sha256]))
  assert.equal(baselineFiles.size, baseline.length, "duplicate baseline path")

  return {
    kind: "frozen-uncommitted-inputs",
    inputs,
    inputsSha256: sha256(JSON.stringify(inputs)),
    baselineManifestSha256: bytes ? sha256(bytes) : null,
    delta: Object.entries(inputs)
      .filter(([path, hash]) => baselineFiles.get(path) !== hash)
      .map(([path, hash]) => ({
        path,
        baselineSha256: baselineFiles.get(path) ?? null,
        sha256: hash
      }))
  }
}

type Snapshot = ReturnType<typeof freezeInputs>

export const assertFrozen = (before: Snapshot, after: Snapshot) => {
  assert.deepEqual(after.inputs, before.inputs, "qualification input bytes changed")
  assert.equal(after.baselineManifestSha256, before.baselineManifestSha256, "baseline changed")
}

export const mutationControls = (root: string) => {
  const directory = fs.mkdtempSync(join(root, "apps/playground-worker/tests/qualification/negative-"))
  const path = join(directory, "input.txt")

  try {
    fs.writeFileSync(path, "original bytes")
    const before = freezeInputs(root, [directory])
    assert.equal(Object.keys(before.inputs).length, 1, "negative control must hash a real input")
    fs.writeFileSync(path, "changed bytes")

    assert.throws(() => assertFrozen(before, freezeInputs(root, [directory])), {
      code: "ERR_ASSERTION"
    })

    fs.writeFileSync(path, "original bytes")
    assertFrozen(before, freezeInputs(root, [directory]))
    fs.writeFileSync(join(directory, "added.txt"), "added input")

    assert.throws(() => assertFrozen(before, freezeInputs(root, [directory])), {
      code: "ERR_ASSERTION"
    })

    fs.rmSync(join(directory, "added.txt"))
    fs.rmSync(path)

    assert.throws(() => assertFrozen(before, freezeInputs(root, [directory])), {
      code: "ERR_ASSERTION"
    })

    return [
      "real file byte mutation rejected",
      "real input deletion rejected",
      "real input addition rejected",
      "restored bytes accepted"
    ]
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}
