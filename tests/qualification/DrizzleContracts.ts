import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const expected = [
  ["decodedAttempts", "TS2339"],
  ["badQueryError", "TS2322"],
  ["badTransactionError", "TS2322"],
  ["badJoinedError", "TS2322"],
  ["badOutput", "TS2322"],
  ["missingCaller", "TS2375"],
  ['values({ id: "wrong"', "TS2769"],
  ["badQueueObject", "TS2322"],
  ["missingQueueChoice", "TS2345"]
] as const

// Each driver first compiles the annotated contract with its application.
// Then prove that every removed suppression exposes the intended error.
export const negativeDiagnostics = (cwd: string) => {
  const lines = readFileSync(join(cwd, "ContractProbes.mts"), "utf8")
    .split("\n")
    .filter((line) => !line.includes("@ts-expect-error"))

  writeFileSync(join(cwd, "Negative.mts"), lines.join("\n"))

  writeFileSync(
    join(cwd, "tsconfig.negative.json"),
    JSON.stringify({
      extends: "./tsconfig.json",
      include: ["Negative.mts"],
      compilerOptions: { noEmit: true }
    })
  )

  const negative = spawnSync(
    process.execPath,
    ["node_modules/typescript/bin/tsc", "-p", "tsconfig.negative.json", "--pretty", "false"],
    { cwd, encoding: "utf8", timeout: 60_000 }
  )

  const log = (negative.stdout ?? "") + (negative.stderr ?? "")
  writeFileSync(join(cwd, "negative-contracts.log"), log)
  assert.ifError(negative.error)
  assert.equal(negative.status, 1, log)

  const diagnostics = log.split("\n").filter((line) => /error TS\d+:/.test(line))
  assert.equal(diagnostics.length, expected.length, negative.stdout)

  return expected.map((oracle, i) => {
    const [marker, code] = oracle
    const diagnostic = diagnostics[i]
    assert(diagnostic)
    const location = /^Negative\.mts\((\d+),\d+\): error (TS\d+):/.exec(diagnostic)
    assert(location && lines[Number(location[1]) - 1]?.includes(marker) && location[2] === code, diagnostic)

    return { line: Number(location[1]), code }
  })
}
