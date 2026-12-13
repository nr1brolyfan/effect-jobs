// One process per profile/runtime. Only the Node process also owns a local workerd.
import assert from "node:assert/strict"
import * as fs from "node:fs"
import { join } from "node:path"
import { Effect, Schema } from "effect"
import * as Tables from "effect-jobs/PostgreSqlSchema"
import * as Runtime from "miniflare"
import { Pool } from "pg"
import * as Migrations from "../../src/persistence/MigrationRegistry.js"
import { probe as postgres } from "../cloudflare/RealPgProbe.js"
import { probe as executor } from "./Probe.js"

const profile = process.argv[2]
assert(profile === "executor" || profile === "cloudflare")
const privatePath = process.env.EXECUTOR_PRIVATE_CONFIG
const directory = process.env.EXECUTOR_EVIDENCE
assert(directory && privatePath)
const evidence = profile === "executor" ? directory : join(directory, "cloudflare")
const runtime = process.versions.bun ? "bun" : "node"
const prefix = profile === "executor" ? "executor" : "cf"
const local = `${prefix}_${runtime}`
const schemas = runtime === "node" ? [local, `${prefix}_workerd`] : [local]

const decodeConfig = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      user: Schema.Literal("executor_probe"),
      database: Schema.Literal("executor_probe"),
      password: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
      port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))
    })
  )
)

const readConfig = (path: string) => {
  const contents = fs.readFileSync(path, "utf8")

  try {
    return decodeConfig(contents)
  } catch {
    throw new Error("Invalid disposable PostgreSQL configuration")
  }
}

const cfg = readConfig(privatePath)
const url = `postgres://${cfg.user}:${cfg.password}@127.0.0.1:${cfg.port}/${cfg.database}`
const admin = new Pool({ ...cfg, host: "127.0.0.1", connectionTimeoutMillis: 2000, statement_timeout: 10000 })

const migrate = async (schema: string) => {
  await admin.query(`CREATE SCHEMA ${schema}`)

  if (profile === "executor") {
    for (const migration of Migrations.migrations(schema)) {
      await admin.query(migration.sql)
    }

    return
  }

  await admin.query(Tables.migration(Tables.tables({ schema })))

  await admin.query(`CREATE TABLE ${schema}.activation(expires_at bigint);
    INSERT INTO ${schema}.activation VALUES (floor(extract(epoch FROM clock_timestamp())*1000)::bigint+60000);
    CREATE TABLE ${schema}.domain(id text PRIMARY KEY);
    CREATE TABLE ${schema}.receipts(id text PRIMARY KEY REFERENCES ${schema}.domain(id),job_id text REFERENCES ${schema}.jobs(id));
    CREATE TABLE ${schema}.audit(job_id text,pid int,xid text);
    CREATE FUNCTION ${schema}.audit_job() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO ${schema}.audit VALUES (NEW.id,pg_backend_pid(),txid_current()::text); RETURN NEW; END $$;
    CREATE TRIGGER audit_job AFTER INSERT ON ${schema}.jobs FOR EACH ROW EXECUTE FUNCTION ${schema}.audit_job();`)
}

const checks: string[] = []

const report: Record<string, unknown> = {
  profile,
  runtime,
  version: process.versions.bun ?? process.version,
  startedAt: new Date().toISOString(),
  checks,
  hosted: "NotTested"
}

const workerd = async () => {
  const mf = new Runtime.Miniflare(
    Runtime.convertV4MiniflareOptions({
      modules: true,
      script: fs.readFileSync("Worker.js", "utf8"),
      compatibilityDate: "2026-10-01",
      compatibilityFlags: ["nodejs_compat"],
      durableObjects: { PROBE: { className: "Probe", useSQLite: true } },
      durableObjectsPersist: false,
      hyperdrives: { PG: url },
      bindings: { PROFILE: profile },
      outboundService: () => new Response("HTTP denied", { status: 403 })
    })
  )

  try {
    const response = await mf.dispatchFetch(`https://probe.invalid/${profile}`)

    const result = Schema.decodeUnknownSync(
      Schema.Struct({
        status: Schema.Literals(["PASS", "FAIL"]).pipe(Schema.optionalKey),
        postgres: Schema.Literal("PASS").pipe(Schema.optionalKey),
        checks: Schema.Array(Schema.String),
        nativeAlarmSet: Schema.Boolean.pipe(Schema.optionalKey),
        hosted: Schema.Literal("NotTested").pipe(Schema.optionalKey),
        cpuCrashNetwork: Schema.Literal("NotTested").pipe(Schema.optionalKey),
        scheduledAlarm: Schema.Literal("NotTested").pipe(Schema.optionalKey)
      })
    )(await response.json())

    report.workerd = result
    assert.equal(response.status, 200)
    assert.equal(profile === "executor" ? result.status : result.postgres, "PASS")
    assert.equal(result.nativeAlarmSet, true)
    assert.deepEqual(result.checks, checks)
  } finally {
    await mf.dispose()
  }
}

try {
  const version = Schema.decodeUnknownSync(Schema.Struct({ server_version: Schema.String }))(
    (await admin.query("SHOW server_version")).rows[0]
  )

  report.serverVersion = version.server_version
  assert.match(version.server_version, /^16\.15\b/)

  for (const schema of schemas) {
    await migrate(schema)
  }

  let alarmAt: number | null = null

  const alarm = {
    set: (at: number) =>
      Effect.sync(() => {
        alarmAt = at
      }),
    clear: Effect.sync(() => {
      alarmAt = null
    })
  }

  report.local =
    profile === "executor"
      ? await Effect.runPromise(executor(url, local, alarm, checks))
      : await Effect.runPromise(postgres(url, local, alarm, checks))

  assert(alarmAt !== null)

  if (runtime === "node") {
    await workerd()
  }

  report.status = "PASS"
} catch (error) {
  // Never serialize raw SQL, credentials, assertion payloads or provider errors.
  report.status = "FAIL"
  report.failureClass = error instanceof Error ? error.constructor.name : "Unknown"

  if (error instanceof assert.AssertionError) {
    report.assertionCode = error.code
    report.operator = error.operator
  }

  if (error instanceof Error) {
    report.frames = error.stack?.match(/(?:Probe|Harness)\.js:\d+:\d+/g)
  }

  process.exitCode = 1
} finally {
  try {
    const sessions = Schema.decodeUnknownSync(Schema.Struct({ n: Schema.Int }))(
      (
        await admin.query(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()"
        )
      ).rows[0]
    )

    report.remainingSessions = sessions.n
    assert.equal(sessions.n, 0)

    for (const schema of schemas) {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    }
  } catch {
    report.status = "FAIL"
    report.cleanupFailure = "driver sessions or schema cleanup"
    process.exitCode = 1
  } finally {
    await admin.end()
  }

  report.finishedAt = new Date().toISOString()
  fs.writeFileSync(join(evidence, `${runtime}-receipt.json`), JSON.stringify(report, null, 2) + "\n")
  console.log(JSON.stringify(report))
}
