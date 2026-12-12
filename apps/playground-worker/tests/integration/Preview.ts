// User-invoked foreground preview; manual shutdown disposes workerd and scoped DB use.
import { resolve } from "node:path"
import { Pool } from "pg"

const { createLocal, readQualificationConfiguration } = (await import(
  new URL("./Local.ts", import.meta.url).href
)) as typeof import("./Local.js")

const root = resolve(import.meta.dirname, "../../../..")

const { migrations } = (await import(
  `${root}/.toolchain/integration/Migrations.mjs`
)) as typeof import("./SchemaEntry.js")

const cfg = readQualificationConfiguration()

const pool = new Pool({
  host: "127.0.0.1",
  port: cfg.port,
  user: cfg.user,
  password: cfg.password,
  database: cfg.database,
  connectionTimeoutMillis: 2000,
  statement_timeout: 5000
})

let mf: Awaited<ReturnType<typeof createLocal>>["mf"] | undefined
let poolEnded = false

try {
  await pool.query(`CREATE SCHEMA "${cfg.schema}"`)

  for (const migration of migrations(cfg.schema)) {
    await pool.query(migration.sql)
  }

  await pool.end()
  poolEnded = true
  cfg.connectionString = `postgres://${cfg.user}:${cfg.password}@127.0.0.1:${cfg.port}/${cfg.database}`

  const local = await createLocal(cfg, {
    https: false,
    localPrivate: true,
    port: Number(process.env.PLAYGROUND_PORT ?? 8787)
  })

  mf = local.mf
  await mf.dispatchFetch(local.origin + "/demo")
  const readyBy = Date.now() + 60_000

  while (!(await mf.dispatchFetch(local.origin + "/api/demo")).ok) {
    if (Date.now() > readyBy) {
      throw new Error("Demo seed readiness timeout")
    }

    await new Promise((done) => setTimeout(done, 500))
  }

  console.log(
    JSON.stringify({
      url: local.origin + "/jobs",
      demoUrl: local.origin + "/demo",
      expires: null,
      stop: "Ctrl-C in this foreground command; wrapper removes its exact PG container",
      tls: "HTTP loopback preview; no certificate required",
      hosted: "NotTested"
    })
  )

  await new Promise<void>((done) => {
    process.once("SIGINT", done)
    process.once("SIGTERM", done)
  })
} catch (error) {
  console.log(
    JSON.stringify({ status: "FAIL", failureClass: error instanceof Error ? error.name : "Unknown" })
  )

  process.exitCode = 1
} finally {
  if (mf) {
    await mf.dispose()
  }

  if (!poolEnded) {
    await pool.end()
  }
}
