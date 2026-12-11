import { randomUUID } from "node:crypto"
import { Client } from "pg"
import { expect, it } from "vitest"
import { migrations } from "../../src/persistence/MigrationRegistry.js"
import { relations } from "../../src/persistence/authority/Schema.js"

// Explicit opt-in to a disposable server; each case owns a fresh schema.
const connectionString = process.env.PLAYGROUND_PERSISTENCE_TEST_URL
const pgTest = it.skipIf(connectionString === undefined)

const withDatabase = async (test: (db: ReturnType<typeof fixture>) => Promise<void>) => {
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 2_000,
    statement_timeout: 5_000,
    lock_timeout: 2_000
  })
  const schema = `operator_ddl_${randomUUID().replaceAll("-", "")}`
  try {
    await client.connect()
    const version = await client.query("SHOW server_version")
    expect(version.rows).toEqual([{ server_version: expect.stringMatching(/^16\./) }])
    await client.query(`CREATE SCHEMA "${schema}"`)
    try {
      await test(fixture(client, schema))
    } finally {
      await client.query(`DROP SCHEMA "${schema}" CASCADE`)
    }
  } finally {
    await client.end()
  }
}

const fixture = (client: Client, schema: string) => {
  const t = {
    ...relations(schema),
    payloads: `"${schema}"."job_payloads"`,
    redrives: `"${schema}"."operator_redrives"`
  }
  const history = migrations(schema)
  const migrate = async (from: number, through: number) => {
    await client.query("BEGIN")
    try {
      for (const migration of history.slice(from, through)) {
        await client.query(migration.sql)
      }
      await client.query("COMMIT")
    } catch (error) {
      await client.query("ROLLBACK")
      throw error
    }
  }
  const sandbox = (id: string, retained: string, demo: boolean) =>
    client.query(
      `INSERT INTO ${t.sandboxes}(sandbox_id, generation, expires_at, credential_hash, retained_jobs, demo_owned)
       VALUES ($1, 1, 1000, $1, $2, $3)`,
      [id, retained, demo]
    )
  const job = (id: string, state: string, completed: number | null) =>
    client.query(
      `INSERT INTO ${t.jobs}(id, operation, operation_id, slot, queue, kind, version, policy,
        state, available_at, updated_at, completed_at)
       VALUES ($1, 'fixture', $1, 'fixture', 'fixture', 'fixture', 1, '{}', $2, 1, 1, $3)`,
      [id, state, completed]
    )
  const admission = (requestId: string, operation: string, command: string | null) =>
    client.query(
      `INSERT INTO ${t.admission}(sandbox_id, generation, operation, request_id, operator_command)
       VALUES ('private', 1, $1, $2, $3)`,
      [operation, requestId, command]
    )
  const checks = (relation: string) =>
    client.query(
      `SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint
       WHERE conrelid=$1::regclass AND contype='c' ORDER BY conname`,
      [relation]
    )
  return { client, schema, t, migrate, sandbox, job, admission, checks }
}

pgTest(
  "v5 replaces the v3 retained-jobs constraint without rewriting retained rows",
  () =>
    withDatabase(async (db) => {
      await db.migrate(0, 3)
      const { client, t } = db
      await db.sandbox("demo", "20000", true)
      await db.sandbox("private", "100", false)
      await expect(db.sandbox("over-private-v3", "101", false)).rejects.toMatchObject({
        code: "23514",
        constraint: "sandboxes_check"
      })
      await expect(db.sandbox("over-demo-v3", "20001", true)).rejects.toMatchObject({
        code: "23514",
        constraint: "sandboxes_check"
      })

      const retained = `SELECT sandbox_id, demo_owned, retained_jobs::text FROM ${t.sandboxes} ORDER BY sandbox_id`
      const before = (await client.query(retained)).rows
      expect(before).toEqual([
        { sandbox_id: "demo", demo_owned: true, retained_jobs: "20000" },
        { sandbox_id: "private", demo_owned: false, retained_jobs: "100" }
      ])
      await db.migrate(3, 5)
      expect((await client.query(retained)).rows).toEqual(before)
      expect(
        (
          await client.query(
            `SELECT DISTINCT pg_typeof(retained_jobs)::text AS type FROM ${t.sandboxes}`
          )
        ).rows
      ).toEqual([{ type: "bigint" }])

      await db.sandbox("large-private", "9007199254740991", false)
      for (const probe of [
        { id: "too-large", retained: "9007199254740992", demo: false },
        { id: "negative", retained: "-1", demo: false },
        { id: "over-demo-v5", retained: "20001", demo: true }
      ]) {
        await expect(
          db.sandbox(probe.id, probe.retained, probe.demo)
        ).rejects.toMatchObject({
          code: "23514",
          constraint: "sandboxes_retained_jobs_check"
        })
      }
      expect((await client.query(retained)).rows).toEqual([
        before[0],
        {
          sandbox_id: "large-private",
          demo_owned: false,
          retained_jobs: "9007199254740991"
        },
        before[1]
      ])
    })
)

pgTest(
  "v4 admits valid lifecycle and operator evidence and rejects invalid artifacts",
  () =>
    withDatabase(async (db) => {
      const { client, t } = db
      await db.migrate(0, 3)
      await db.sandbox("private", "0", false)
      await db.sandbox("other", "0", false)
      await db.job("source", "Dead", 100)
      await db.job("successor", "Pending", null)
      await db.job("foreign", "Pending", null)
      await expect(db.job("cancelled", "Cancelled", null)).rejects.toMatchObject({
        code: "23514",
        constraint: "jobs_state_check"
      })
      await client.query(
        `INSERT INTO ${t.associations} VALUES
         ('private', 1, 'source', '{}'), ('private', 1, 'successor', '{}'), ('other', 1, 'foreign', '{}')`
      )
      await client.query(
        `INSERT INTO ${t.payloads} VALUES ('source', 1, '\\x01', '\\x02'), ('successor', 1, '\\x03', '\\x04')`
      )
      await client.query(
        `INSERT INTO ${t.admission} VALUES ('private', 1, 'Scenario', 'legacy');
       INSERT INTO ${t.receipts} VALUES ('private', 1, 'Scenario', 'legacy', '{"legacy":true}')`
      )
      const artifacts = `SELECT job_id, encode(payload,'hex') AS payload, encode(projection,'hex') AS projection
                       FROM ${t.payloads} ORDER BY job_id`

      await db.migrate(3, 4)
      await db.job("cancelled", "Cancelled", 100)
      await expect(
        db.job("missing-terminal-time", "Cancelled", null)
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "jobs_check2"
      })
      await expect(db.job("invalid-state", "Unexpected", null)).rejects.toMatchObject({
        code: "23514",
        constraint: "jobs_state_check"
      })

      await db.admission("redrive", "Operator", '{"action":"redrive"}')
      await db.admission("max-bytes", "Operator", "é".repeat(2048))
      await expect(db.admission("missing", "Operator", null)).rejects.toMatchObject({
        code: "23514",
        constraint: "operator_command_required"
      })
      await expect(db.admission("wrong-operation", "Reset", "{}")).rejects.toMatchObject({
        code: "23514",
        constraint: "operator_command_required"
      })
      for (const command of ["", "é".repeat(2048) + " "]) {
        await expect(
          db.admission("bad-length", "Operator", command)
        ).rejects.toMatchObject({
          code: "23514",
          constraint: "operator_command_bounded"
        })
      }
      await client.query(
        `INSERT INTO ${t.admission} VALUES ('other', 1, 'Operator', 'redrive', '{}');
       INSERT INTO ${t.receipts} VALUES
       ('private', 1, 'Operator', 'redrive', '{"exact":"operator"}'),
       ('other', 1, 'Operator', 'redrive', '{"exact":"foreign"}')`
      )
      const redrive = (
        sandbox: string,
        request: string,
        state: string,
        successor: string
      ) =>
        client.query(
          `INSERT INTO ${t.redrives}
         (sandbox_id,generation,request_id,source_job_id,source_state,source_lifecycle_version,successor_job_id,observed_at)
         VALUES ($1,1,$2,'source',$3,0,$4,100)`,
          [sandbox, request, state, successor]
        )
      await expect(
        redrive("private", "redrive", "Completed", "successor")
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "operator_redrives_source_state_check"
      })
      await expect(redrive("private", "redrive", "Dead", "source")).rejects.toMatchObject(
        {
          code: "23514",
          constraint: "operator_redrives_check"
        }
      )
      await expect(
        redrive("private", "max-bytes", "Dead", "successor")
      ).rejects.toMatchObject({
        code: "23503",
        constraint: "operator_redrives_sandbox_id_generation_operation_request__fkey"
      })
      await expect(redrive("other", "redrive", "Dead", "foreign")).rejects.toMatchObject({
        code: "23503",
        constraint: "operator_redrives_sandbox_id_generation_source_job_id_fkey"
      })
      await expect(
        redrive("private", "redrive", "Dead", "foreign")
      ).rejects.toMatchObject({
        code: "23503",
        constraint: "operator_redrives_sandbox_id_generation_successor_job_id_fkey"
      })
      await redrive("private", "redrive", "Dead", "successor")
      await expect(
        client.query(
          `DELETE FROM ${t.receipts} WHERE sandbox_id='private' AND operation='Operator' AND request_id='redrive'`
        )
      ).rejects.toMatchObject({
        code: "23503",
        constraint: "operator_redrives_sandbox_id_generation_operation_request__fkey"
      })

      expect(
        (await client.query(`SELECT id, state, completed_at FROM ${t.jobs} ORDER BY id`))
          .rows
      ).toEqual([
        { id: "cancelled", state: "Cancelled", completed_at: "100" },
        { id: "foreign", state: "Pending", completed_at: null },
        { id: "source", state: "Dead", completed_at: "100" },
        { id: "successor", state: "Pending", completed_at: null }
      ])
      expect((await client.query(artifacts)).rows).toEqual([
        { job_id: "source", payload: "01", projection: "02" },
        { job_id: "successor", payload: "03", projection: "04" }
      ])
      expect(
        (
          await client.query(
            `SELECT sandbox_id, request_id, receipt FROM ${t.receipts} ORDER BY sandbox_id, request_id`
          )
        ).rows
      ).toEqual([
        { sandbox_id: "other", request_id: "redrive", receipt: { exact: "foreign" } },
        { sandbox_id: "private", request_id: "legacy", receipt: { legacy: true } },
        { sandbox_id: "private", request_id: "redrive", receipt: { exact: "operator" } }
      ])
      expect(
        (
          await client.query(
            `SELECT sandbox_id, request_id, source_job_id, successor_job_id FROM ${t.redrives}`
          )
        ).rows
      ).toEqual([
        {
          sandbox_id: "private",
          request_id: "redrive",
          source_job_id: "source",
          successor_job_id: "successor"
        }
      ])
      expect(
        (await client.query(`SELECT count(*)::int AS count FROM ${t.admission}`)).rows
      ).toEqual([{ count: 4 }])
      expect(
        (await client.query(`SELECT count(*)::int AS count FROM ${t.associations}`)).rows
      ).toEqual([{ count: 3 }])
    })
)

pgTest("v4 refuses ambiguous legacy checks and rolls back a later DDL failure", () =>
  withDatabase(async (db) => {
    const { client, t } = db
    await db.migrate(0, 3)
    await db.sandbox("private", "0", false)
    await db.job("source", "Dead", 100)
    const original = (await db.checks(t.jobs)).rows
    await client.query(
      `ALTER TABLE ${t.jobs} ADD CONSTRAINT duplicate_state
       CHECK (state IN ('Pending','Active','RetryScheduled','Completed','Dead','Isolated'))`
    )
    const ambiguous = (await db.checks(t.jobs)).rows
    await expect(db.migrate(3, 4)).rejects.toMatchObject({
      code: "P0001",
      message: "unsupported operator CHECK constraints"
    })
    expect((await db.checks(t.jobs)).rows).toEqual(ambiguous)

    await client.query(`ALTER TABLE ${t.jobs} DROP CONSTRAINT duplicate_state`)
    await client.query(
      `INSERT INTO ${t.admission} VALUES ('private', 1, 'Operator', 'historical');
       INSERT INTO ${t.receipts} VALUES ('private', 1, 'Operator', 'historical', '{"kept":true}')`
    )
    await expect(db.migrate(3, 4)).rejects.toMatchObject({
      code: "23514",
      constraint: "operator_command_required"
    })
    expect((await db.checks(t.jobs)).rows).toEqual(original)
    await expect(db.job("cancelled", "Cancelled", null)).rejects.toMatchObject({
      code: "23514",
      constraint: "jobs_state_check"
    })
    expect(
      (
        await client.query(
          `SELECT to_regclass($1) AS redrives,
              EXISTS (SELECT FROM pg_attribute WHERE attrelid=$2::regclass
                      AND attname='operator_command' AND NOT attisdropped) AS command_column`,
          [t.redrives, t.admission]
        )
      ).rows
    ).toEqual([{ redrives: null, command_column: false }])
    expect((await client.query(`SELECT id, state FROM ${t.jobs}`)).rows).toEqual([
      { id: "source", state: "Dead" }
    ])
    expect((await client.query(`SELECT request_id FROM ${t.admission}`)).rows).toEqual([
      { request_id: "historical" }
    ])
    expect(
      (await client.query(`SELECT request_id, receipt FROM ${t.receipts}`)).rows
    ).toEqual([{ request_id: "historical", receipt: { kept: true } }])
  })
)
