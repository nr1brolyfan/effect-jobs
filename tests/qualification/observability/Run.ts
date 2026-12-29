import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  copyFileSync,
  mkdirSync,
  mkdtempDisposableSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync
} from "node:fs"
import { resolve } from "node:path"
import * as Schema from "effect/Schema"

const base = resolve(".toolchain/observability")

if (!process.env["OBS_OUTPUT"] || process.env["OBS_SOURCE"]) {
  mkdirSync(base, { recursive: true })
}

const output = process.env["OBS_OUTPUT"]
  ? resolve(process.env["OBS_OUTPUT"])
  : mkdtempSync(resolve(base, "run-"))

mkdirSync(output, { recursive: true })
assert.equal(readdirSync(output).length, 0, "Use a fresh evidence directory")
console.log(`Telemetry evidence: ${output}`)

const { PATH, TMPDIR, OBS_SOURCE, OBS_PACKED, OBS_CONSUMER_ROOT } = process.env
assert(!OBS_PACKED || (OBS_CONSUMER_ROOT && !OBS_SOURCE))
const completed: string[] = []
const receipt = Schema.decodeSync(Schema.fromJsonString(Schema.Struct({ status: Schema.Literal("PASS") })))
let status = "FAIL"

try {
  // Resolve bare imports with the consumer's own loader and dependencies on both runtimes.
  // Source.ts keeps its relative source paths when copied at the same depth.
  using fixture =
    OBS_PACKED && OBS_CONSUMER_ROOT
      ? mkdtempDisposableSync(resolve(OBS_CONSUMER_ROOT, ".observability-"))
      : OBS_SOURCE
        ? mkdtempDisposableSync(resolve(base, "source-"))
        : undefined

  const directory = fixture?.path ?? import.meta.dirname

  if (fixture) {
    copyFileSync(
      resolve(import.meta.dirname, OBS_SOURCE ? "Source.ts" : "Library.ts"),
      resolve(directory, "Library.ts")
    )

    for (const name of ["Probe.ts", "BoundedSink.ts", "Consumer.ts", "Sustained.ts"]) {
      copyFileSync(resolve(import.meta.dirname, name), resolve(directory, name))
    }
  }

  for (const runtime of OBS_SOURCE ? ["bun"] : ["node", "bun"]) {
    for (const probe of ["Consumer", "Sustained"]) {
      const file = `${runtime}-${probe}.json`
      const target = resolve(output, file)

      const result = spawnSync(runtime, [resolve(directory, `${probe}.ts`)], {
        env: { PATH, TMPDIR, OBS_SOURCE, OBS_PACKED, OBS_CONSUMER_ROOT, OBS_RECEIPT: target },
        stdio: "inherit",
        timeout: 30_000,
        killSignal: "SIGKILL"
      })

      assert.ifError(result.error)
      assert.equal(result.status, 0, `${runtime} ${probe}: ${result.signal ?? "nonzero exit"}`)
      receipt(readFileSync(target, "utf8"))
      completed.push(file)
    }
  }

  status = "PASS"
} finally {
  writeFileSync(resolve(output, "receipt.json"), JSON.stringify({ status, completed }, null, 2))
}
