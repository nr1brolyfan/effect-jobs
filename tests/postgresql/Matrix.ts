import assert from "node:assert/strict"
import { type ChildProcess, spawn } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import pg from "pg"
import * as Postgres from "../qualification/DisposablePostgres.ts"
import { readQualificationResource } from "../qualification/Resource.ts"
import { assertComplete } from "./MatrixReport.ts"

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

  const environment = join(directory, "postgres.env")
  const operators = join(directory, "operators.json")
  const password = randomBytes(24).toString("hex")
  let child: ChildProcess | undefined
  let interrupted = false

  const signal = () => {
    interrupted = true
    child?.kill("SIGKILL")
  }

  process.once("SIGINT", signal)
  process.once("SIGTERM", signal)
  let removed = false

  const container = Postgres.container(name, labels)

  try {
    writeFileSync(
      environment,
      `POSTGRES_USER=matrix_admin\nPOSTGRES_DB=effect_jobs_d6\nPOSTGRES_PASSWORD=${password}\n`,
      { mode: 0o600 }
    )

    const actual = container.start(image, environment)

    writeFileSync(
      join(directory, "ownership.json"),
      JSON.stringify({
        container_id: actual.id,
        labels,
        deadline: labels.deadline,
        image: actual.image.Id,
        ports: actual.ports
      })
    )

    const ownership = readQualificationResource(directory)

    const connection = {
      host: "127.0.0.1",
      port: Number(ownership.ports["5432/tcp"][0].HostPort),
      user: "matrix_admin",
      database: "effect_jobs_d6",
      password
    }

    writeFileSync(operators, JSON.stringify(connection), { mode: 0o600 })
    const deadline = Date.now() + 30000

    for (;;) {
      assert(!interrupted, "Matrix interrupted")

      // The suites connect through the host mapping, not the container's socket.
      const client = new pg.Client({
        ...connection,
        connectionTimeoutMillis: 1000,
        query_timeout: 1000
      })

      try {
        await client.connect()
        await client.query("SELECT 1")
        break
      } catch {
        assert(Date.now() < deadline, "PostgreSQL startup deadline")
        await delay(100)
      } finally {
        await client.end()
      }
    }

    const url = `postgres://${connection.user}:${password}@${connection.host}:${connection.port}/${connection.database}`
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
            D6_RESOURCE_DIRECTORY: directory,
            DEMO_TEST_PG_URL: url,
            PLAYGROUND_PERSISTENCE_TEST_URL: url,
            OPERATORS_PG_CONFIG_FILE: operators,
            CREATION_TIME_PRIVATE_CONFIG: operators,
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
      container.remove()
      removed = true
    } finally {
      for (const path of [environment, operators]) {
        rmSync(path, { force: true })
      }

      process.removeListener("SIGINT", signal)
      process.removeListener("SIGTERM", signal)

      writeFileSync(
        join(evidence, "resource.json"),
        JSON.stringify({ runtime: selected, ownedContainerRemoved: removed })
      )
    }
  }
}
