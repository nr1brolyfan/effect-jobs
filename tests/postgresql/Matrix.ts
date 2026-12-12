import assert from "node:assert/strict"
import { type ChildProcess, execFileSync, spawn } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { Schema } from "effect"
import pg from "pg"
import { readQualificationResource } from "../qualification/Resource.mjs"

const { assertComplete } = (await import(
  new URL("./MatrixReport.ts", import.meta.url).href
)) as typeof import("./MatrixReport.js")

const root = fileURLToPath(new URL("../../", import.meta.url))
const runtime = process.argv[2]

assert(
  (runtime === "node" || runtime === "bun" || runtime === "all") && process.argv.length === 3,
  "Usage: node tests/postgresql/Matrix.ts node|bun|all"
)

const docker = (...args: string[]) =>
  execFileSync("docker", args, {
    encoding: "utf8",
    timeout: 15000,
    stdio: ["ignore", "pipe", "pipe"]
  }).trim()

const image = "postgres:16.15-alpine"

const decodeContainer = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      Id: Schema.String,
      Image: Schema.String,
      Config: Schema.Struct({ Labels: Schema.Record(Schema.String, Schema.String) }),
      NetworkSettings: Schema.Struct({ Ports: Schema.JsonObject })
    })
  )
)

const inspect = (name: string) => decodeContainer(docker("inspect", "--format", "{{json .}}", name))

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

  const removeContainer = () => {
    let actual

    try {
      actual = inspect(name)
    } catch (error) {
      if (
        !(
          error instanceof Error &&
          "status" in error &&
          error.status === 1 &&
          "stderr" in error &&
          /No such (object|container)/.test(String(error.stderr))
        )
      ) {
        throw error
      }
    }

    if (actual) {
      assert.equal(actual.Config.Labels.owner, owner, "Refusing foreign container removal")
      assert.equal(actual.Config.Labels.project, labels.project)
      docker("rm", "--force", "--volumes", actual.Id)
    }
  }

  try {
    writeFileSync(
      environment,
      `POSTGRES_USER=matrix_admin\nPOSTGRES_DB=effect_jobs_d6\nPOSTGRES_PASSWORD=${password}\n`,
      { mode: 0o600 }
    )

    const container = docker(
      "create",
      "--pull=never",
      "--name",
      name,
      ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
      "--publish",
      "127.0.0.1::5432",
      "--cpus",
      "2",
      "--memory",
      "1g",
      "--shm-size",
      "256m",
      "--env-file",
      environment,
      image
    )

    docker("start", container)
    const actual = inspect(container)

    writeFileSync(
      join(directory, "ownership.json"),
      JSON.stringify({
        container_id: container,
        labels,
        deadline: labels.deadline,
        image: actual.Image,
        ports: actual.NetworkSettings.Ports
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
      removeContainer()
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
