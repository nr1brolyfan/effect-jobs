import assert from "node:assert/strict"
import { type ChildProcess, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { assertComplete } from "./MatrixReport.ts"
import { database } from "./QualificationDatabase.ts"

const root = fileURLToPath(new URL("../../", import.meta.url))
const runtime = process.argv[2]

assert(
  (runtime === "node" || runtime === "bun" || runtime === "all") && process.argv.length === 3,
  "Usage: node tests/postgresql/Matrix.ts node|bun|all"
)

const image = "postgres:16.15-alpine"

mkdirSync("/tmp/opencode", { recursive: true })

for (const selected of runtime === "all" ? ["node", "bun"] : [runtime]) {
  const directory = mkdtempSync("/tmp/opencode/effect-jobs-pg-matrix-")

  const evidence = process.env.PG_MATRIX_EVIDENCE_DIRECTORY
    ? join(process.env.PG_MATRIX_EVIDENCE_DIRECTORY, selected)
    : join(directory, "reports")

  mkdirSync(evidence, { recursive: true })
  const owner = randomUUID()
  const name = `effect-jobs-pg-matrix-${owner}`

  const labels = {
    project: "52ccc13e-4995-4a3f-be37-6f4cf6bebe3e",
    owner,
    issue: "postgresql-runtime-matrix",
    deadline: new Date(Date.now() + 10 * 60000).toISOString()
  }

  let child: ChildProcess | undefined
  let interrupted = false

  const signal = () => {
    interrupted = true
    child?.kill("SIGKILL")
  }

  process.once("SIGINT", signal)
  process.once("SIGTERM", signal)
  let removed = false

  const resource = database({ name, labels, image, directory, user: "matrix_admin", storage: "volume" })

  try {
    const { url, env } = await resource.start(() => interrupted)
    assert(!interrupted, "Matrix interrupted")
    const report = join(evidence, "results.json")

    const args = [
      "node_modules/vitest/vitest.mjs",
      "run",
      "--config",
      "tests/postgresql/matrix.config.ts",
      "--reporter=default",
      "--reporter=json",
      "--reporter=junit",
      `--outputFile.json=${report}`,
      `--outputFile.junit=${join(evidence, "results.junit.xml")}`
    ]

    const code = await new Promise<number | null>((resolve, reject) => {
      child = spawn(
        selected === "node" ? process.execPath : "bun",
        selected === "bun" ? ["--bun", ...args] : args,
        {
          cwd: root,
          stdio: "inherit",
          timeout: 7 * 60000,
          killSignal: "SIGKILL",
          env: {
            ...process.env,
            ...env,
            DEMO_TEST_PG_URL: url,
            PLAYGROUND_PERSISTENCE_TEST_URL: url,
            PG_EXPECT_RUNTIME: selected,
            D6_EXPECT_RUNTIME: selected
          }
        }
      )

      child.once("error", reject)
      child.once("close", resolve)
    })

    assert(!interrupted && code === 0, `${selected} PostgreSQL tests failed`)
    const passed = assertComplete(JSON.parse(readFileSync(report, "utf8")), root)
    console.log(`PASS: ${selected}, ${passed} tests, no skips; reports: ${evidence}`)
  } finally {
    try {
      resource.remove()
      removed = true
    } finally {
      process.removeListener("SIGINT", signal)
      process.removeListener("SIGTERM", signal)

      writeFileSync(
        join(evidence, "resource.json"),
        JSON.stringify({
          runtime: selected,
          ownedContainerRemoved: removed,
          privateConfigRemoved: resource.privateConfigRemoved
        })
      )
    }
  }
}
