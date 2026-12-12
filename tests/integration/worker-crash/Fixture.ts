import { spawn, type ChildProcess } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import * as Fs from "node:fs"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { Schema } from "effect"
import pg from "pg"
import * as Postgres from "../../qualification/DisposablePostgres.ts"
import * as Scenario from "./Scenario.ts"

const decodeMessage = Schema.decodeUnknownOption(Scenario.Message)

export interface Child {
  readonly process: ChildProcess
  readonly messages: Scenario.Message[]
  readonly closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  readonly kill: () => Promise<void>
}

export const createFixture = async () => {
  Fs.mkdirSync("/tmp/opencode", { recursive: true })
  const directory = Fs.mkdtempSync("/tmp/opencode/effect-jobs-worker-crash-")
  const token = randomUUID()
  const name = `effect-jobs-worker-crash-${token}`
  const environment = join(directory, "postgres.env")
  const privateFile = join(directory, "private.json")
  const password = randomBytes(24).toString("hex")
  const children = new Set<Child>()
  const container = Postgres.container(name, { "effect-jobs.crash.owner": token })
  let pool: pg.Pool | undefined

  const signal = () => {
    for (const child of children) {
      child.process.kill("SIGKILL")
    }

    try {
      container.remove()
    } finally {
      process.exitCode = 1
    }
  }

  const close = async () => {
    let removed = false

    try {
      try {
        await Promise.all([...children].map((child) => child.kill()))
      } finally {
        await pool?.end()
      }
    } finally {
      try {
        container.remove()
        removed = true
      } finally {
        for (const path of [environment, privateFile]) {
          try {
            Fs.rmSync(path, { force: true })
          } catch {
            process.exitCode = 1
          }
        }

        process.removeListener("SIGINT", signal)
        process.removeListener("SIGTERM", signal)

        Fs.writeFileSync(
          join(directory, "resource.json"),
          JSON.stringify({ name, ownedContainerRemoved: removed })
        )
      }
    }
  }

  process.once("SIGINT", signal)
  process.once("SIGTERM", signal)

  try {
    Fs.writeFileSync(
      environment,
      `POSTGRES_USER=crash_admin\nPOSTGRES_DB=effect_jobs_crash\nPOSTGRES_PASSWORD=${password}\n`,
      { mode: 0o600 }
    )

    const { image, port } = container.start("postgres:16.15-alpine", environment)

    const connection = Scenario.Connection.make({
      host: "127.0.0.1",
      port,
      database: "effect_jobs_crash",
      password,
      idle_in_transaction_session_timeout: 5000
    })

    pool = new pg.Pool({
      ...connection,
      user: "crash_admin",
      connectionTimeoutMillis: 1000,
      statement_timeout: 2000,
      query_timeout: 3000,
      max: 2
    })

    const deadline = Date.now() + 30000

    for (;;) {
      try {
        await pool.query("SELECT 1")
        break
      } catch {
        if (Date.now() >= deadline) {
          throw new Error("PostgreSQL startup deadline")
        }

        await delay(100)
      }
    }

    await pool.query("CREATE SCHEMA crash_fixture; CREATE SCHEMA crash_provider")
    await pool.query(Scenario.migration)

    await pool.query(`CREATE TABLE crash_provider.effects (idempotency_key text PRIMARY KEY, requests integer NOT NULL);
      CREATE ROLE crash_runtime LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
      GRANT USAGE ON SCHEMA crash_fixture,crash_provider TO crash_runtime;
      GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA crash_fixture,crash_provider TO crash_runtime`)

    Fs.writeFileSync(privateFile, JSON.stringify({ connection }), { mode: 0o600 })

    Fs.writeFileSync(
      join(directory, "metadata.json"),
      JSON.stringify({
        imageId: image.Id,
        node: process.version,
        server: (await pool.query("SHOW server_version")).rows[0].server_version
      })
    )

    const startWorker = (hold = false) => {
      const messages: Scenario.Message[] = []

      const process = spawn(
        globalThis.process.execPath,
        [fileURLToPath(new URL("Worker.ts", import.meta.url)), privateFile, hold ? "hold" : "complete"],
        {
          stdio: ["ignore", "ignore", "ignore", "ipc"]
        }
      )

      process.on("message", (message) => {
        const decoded = decodeMessage(message)
        messages.push(decoded._tag === "Some" ? decoded.value : { type: "failed" })
      })

      process.on("error", () => messages.push({ type: "failed" }))

      const closed: Child["closed"] = new Promise((resolve) => {
        process.once("close", (code, signal) => resolve({ code, signal }))
      })

      const child: Child = {
        process,
        messages,
        closed,
        kill: async () => {
          if (process.exitCode === null && process.signalCode === null) {
            process.kill("SIGKILL")
          }

          await closed
          children.delete(child)
        }
      }

      children.add(child)

      return child
    }

    return { pool, connection, directory, close, startWorker }
  } catch (error) {
    await close()
    throw error
  }
}
