/* oxlint-disable effecttsgo/unstable-api-usage -- Exercise the application's pinned native PostgreSQL driver. */
import { createHash } from "node:crypto"
import { SandboxRef } from "@effect-jobs/playground-contracts/Sandbox"
import * as Pg from "@effect/sql-pg/PgClient"
import { Effect, Logger, Redacted, References, Result, Schema } from "effect"
import * as FailureCode from "effect-jobs/FailureCode"
import { JobId } from "effect-jobs/JobId"
import type { JobAddress } from "effect-jobs/JobIdentity"
import * as Codec from "effect-jobs/JobPayloadCodec"
import { defaultPolicy, PersistedJobPolicy } from "effect-jobs/JobPolicy"
import * as Reactivity from "effect/reactivity/Reactivity"
import { SqlClient } from "effect/sql/SqlClient"
import { expect, it } from "vitest"
import * as Event from "../../src/execution/Event.js"
import * as AuthoritySchema from "../../src/persistence/authority/Schema.js"
import * as Migrations from "../../src/persistence/MigrationRegistry.js"
import * as Definitions from "../../src/scenarios/Definitions.js"
import * as Cursor from "../../src/server/read/CursorCodec.js"
import { Application } from "../../src/server/Services.js"
import { migrationCommand } from "../repairs/PostgreSqlQualification.js"
import { definitions } from "../scenarios/Setup.js"

// Explicit opt-in; this suite creates and drops its own schema on disposable PG.
const connectionString = process.env.PLAYGROUND_PERSISTENCE_TEST_URL
const pgTest = it.skipIf(connectionString === undefined)
const credential = "ab".repeat(32)
const cursorKey = "cd".repeat(32)
const makeRef = Schema.decodeUnknownSync(SandboxRef)
const makeJobId = Schema.decodeUnknownSync(JobId)
const policy = JSON.stringify(Schema.encodeSync(PersistedJobPolicy)(defaultPolicy))

const sandbox = makeRef({
  sandboxId: "public-demo-00000000-0000-0000-0000-000000000001",
  generation: 1
})

const other = makeRef({
  sandboxId: "00000000-0000-0000-0000-000000000002",
  generation: 1
})

const payload = {
  sandbox,
  version: 1,
  seed: 1,
  sequence: 1,
  behavior: "success",
  actor: "demo-customer",
  tenant: "demo-tenant-a",
  order: "demo-order-a"
} satisfies Definitions.Payload

const related = { syntheticActor: payload.actor, syntheticOrderId: payload.order }
const timestamp = 10

const withDatabase = <A, E>(
  use: (fixture: ReturnType<typeof fixtureFor>) => Effect.Effect<A, E>,
  through = 7
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* Pg.make({
          url: Redacted.make(connectionString!),
          maxConnections: 2,
          connectTimeout: "2 seconds",
          startupParameters: { statement_timeout: "5000", lock_timeout: "2000" }
        })

        const [version] = yield* client.unsafe<{ server_version: string }>("SHOW server_version")
        expect(version?.server_version).toMatch(/^16\./)
        const schema = `persistence_${crypto.randomUUID().replaceAll("-", "")}`

        yield* Effect.acquireRelease(client.unsafe(`CREATE SCHEMA "${schema}"`), () =>
          client.unsafe(`DROP SCHEMA "${schema}" CASCADE`).pipe(Effect.orDie)
        )

        const fixture = fixtureFor(client, schema)
        yield* fixture.migrate(0, through)

        return yield* use(fixture)
      })
    ).pipe(Effect.provide(Reactivity.layer), Effect.timeout("30 seconds"))
  )

const fixtureFor = (client: Pg.PgClient & SqlClient, schema: string) => {
  const tables = {
    ...AuthoritySchema.relations(schema),
    payloads: `"${schema}"."job_payloads"`
  }

  const migrations = Migrations.migrations(schema)

  const applyMigrations = (from: number, through: number) =>
    Effect.forEach(
      migrations.slice(from, through),
      (migration) =>
        Effect.gen(function* () {
          if (migration.id === "playground-job-repairs-v6") {
            yield* client.unsafe(Migrations.preflightRepairs(schema))
          }

          yield* client.unsafe(migrationCommand(migration.sql))
        }),
      { discard: true }
    )

  const addSandbox = (ref: SandboxRef, hash: string) =>
    client.unsafe(
      `INSERT INTO ${tables.sandboxes}(sandbox_id,generation,expires_at,credential_hash)
       VALUES ($1,$2,253402300799999,$3)`,
      [ref.sandboxId, ref.generation, hash]
    )

  const accessSandbox = (ref: SandboxRef) =>
    addSandbox(ref, createHash("sha256").update(credential).digest("hex"))

  const addJob = (
    id: JobId,
    ref: SandboxRef,
    relations: object = related,
    catalog: JobAddress = definitions.catalogFor(definitions.WelcomeEmail)
  ) =>
    Effect.gen(function* () {
      yield* client.unsafe(
        `INSERT INTO ${tables.jobs}(id,operation,operation_id,slot,queue,kind,version,policy,state,available_at,updated_at)
         VALUES($1,'playground.synthetic',$1,'welcome-email',$2,$3,$4,$5::jsonb,'Pending',$6,$6)`,
        [id, catalog.queue, catalog.name, catalog.version, policy, timestamp + 1]
      )

      yield* client.unsafe(
        `INSERT INTO ${tables.associations}(sandbox_id,generation,job_id,relations) VALUES ($1,$2,$3,$4::jsonb)`,
        [ref.sandboxId, ref.generation, id, JSON.stringify(relations)]
      )
    })

  const addReceipt = (
    ref: SandboxRef,
    operation: string,
    requestId: string,
    command: object,
    result: object
  ) =>
    Effect.gen(function* () {
      const key = [ref.sandboxId, ref.generation, operation, requestId]

      yield* client.unsafe(
        `INSERT INTO ${tables.admission}(sandbox_id,generation,operation,request_id,operator_command) VALUES($1,$2,$3,$4,$5)`,
        [...key, operation === "Operator" ? JSON.stringify(command) : null]
      )

      yield* client.unsafe(`INSERT INTO ${tables.receipts} VALUES($1,$2,$3,$4,$5::jsonb)`, [
        ...key,
        JSON.stringify(operation === "Operator" ? { command, result } : { _tag: operation, command, result })
      ])
    })

  const snapshot = (table: string) =>
    client.unsafe(`SELECT row_to_json(t)::text AS row FROM ${table} t ORDER BY 1`)

  return {
    client,
    tables,
    schema,
    applyMigrations,
    migrate: (from: number, through: number) => client.withTransaction(applyMigrations(from, through)),
    addSandbox,
    accessSandbox,
    addJob,
    addReceipt,
    snapshot,
    runApp: <A, E>(operation: Effect.Effect<A, E, Application>, kick = Effect.void) =>
      Event.run(
        {
          schema,
          connectionString: connectionString!,
          encryptionKey: "01".repeat(32),
          fingerprintKey: "02".repeat(32),
          cursorKey
        },
        kick,
        operation,
        definitions
      )
  }
}

pgTest("scopes identifier and failure searches, counts and signed cursors to the same filtered set", () =>
  withDatabase((db) =>
    Effect.gen(function* () {
      yield* db.accessSandbox(sandbox)
      yield* db.addSandbox(other, "unrelated-synthetic-credential")
      const codes = FailureCode.define({ missing: "recipient_not_found", domain: "domain_not_found" })
      const queue = definitions.catalogFor(definitions.WelcomeEmail).queue
      const customer = { syntheticActor: "cus_F7N4V9", syntheticOrderId: "ORD-10513" }

      for (const id of ["mail-a", "mail-b", "mail-c", "mail-d", "mail-e", "mail-f"]) {
        yield* db.addJob(
          makeJobId(id),
          id === "mail-e" ? other : sandbox,
          id === "mail-c" ? { ...customer, syntheticOrderId: "ORD-10924" } : customer,
          id === "mail-f" ? definitions.catalogFor(definitions.CatalogSync) : undefined
        )
      }

      yield* db.client.unsafe(
        `UPDATE ${db.tables.jobs} SET state='Dead',completed_at=30,
          updated_at=CASE WHEN id='mail-d' THEN 30 ELSE 20 END,
          last_failure_code=CASE WHEN id='mail-a' THEN $1 ELSE $2 END`,
        [codes.domain, codes.missing]
      )

      yield* db.runApp(
        Effect.gen(function* () {
          const app = yield* Application
          const access = yield* app.authenticate(Redacted.make(credential))
          const filters = { queue, search: "CUS_f7n", updatedFrom: 20, updatedBefore: 30 }
          const query = { sandbox, filters, limit: 1 }
          const first = yield* app.list(access, query)
          expect(first.items.map((row) => row.jobId)).toEqual(["mail-a"])
          expect(first.stats.total).toBe(5)
          expect(first.filteredTotal).toBe(3)

          expect(first.failureCounts).toEqual([
            { code: codes.missing, count: 2 },
            { code: codes.domain, count: 1 }
          ])

          expect(JSON.stringify(first)).not.toContain(customer.syntheticActor)
          const cursor = first.nextCursor!
          const next = yield* app.list(access, { ...query, cursor })
          expect(next.items.map((row) => row.jobId)).toEqual(["mail-b"])
          expect(next.failureCounts).toEqual(first.failureCounts)
          expect(next.filteredTotal).toBe(3)

          for (const change of [
            { search: "cus_" },
            { queue: undefined },
            { failure: codes.domain },
            { updatedFrom: 19 },
            { updatedBefore: 31 },
            { search: undefined, order: "ORD-10513" }
          ] as const) {
            expect(
              yield* Effect.flip(app.list(access, { ...query, cursor, filters: { ...filters, ...change } }))
            ).toMatchObject({ code: "invalid-request" })
          }

          const problems = yield* app.problems(access, {
            ...query,
            filters: { ...filters, needsAttention: true }
          })

          expect(problems.failureCounts).toEqual(first.failureCounts)
          expect(problems.filteredTotal).toBe(3)

          expect(
            yield* Effect.flip(app.list(access, { ...query, cursor: problems.nextCursor! }))
          ).toMatchObject({ code: "invalid-request" })

          const exact = yield* app.list(access, {
            sandbox,
            filters: { order: "ORD-10513", queue, failure: codes.missing },
            limit: 20
          })

          expect(exact.items.map((row) => row.jobId)).toEqual(["mail-b", "mail-d"])
          const byOrder = yield* app.list(access, { ...query, filters: { search: "ord-109" } })
          expect(byOrder.items.map((row) => row.jobId)).toEqual(["mail-c"])
          const byId = yield* app.list(access, { ...query, filters: { search: "MAIL-D" } })
          expect(byId.items.map((row) => row.jobId)).toEqual(["mail-d"])
          const literal = yield* app.list(access, { ...query, filters: { search: "mail_" } })
          expect(literal).toMatchObject({ filteredTotal: 0, failureCounts: [], items: [] })
        })
      )
    })
  )
)

pgTest(
  "discovers exact scenario and reset receipts without renewing, seeding or replaying",
  () =>
    withDatabase((db) =>
      Effect.gen(function* () {
        const current = { ...sandbox, generation: 2 }
        yield* db.accessSandbox(current)
        yield* db.addSandbox(other, "unrelated-synthetic-credential")
        const request = { sandbox, requestId: "same-request" }

        const scenario = {
          ...request,
          _tag: "Committed",
          jobIds: [makeJobId(crypto.randomUUID())]
        }

        const reset = {
          previous: sandbox,
          current,
          requestId: request.requestId,
          _tag: "Committed"
        }

        yield* db.addReceipt(
          sandbox,
          "Scenario",
          request.requestId,
          { ...request, scenario: "success", count: 1 },
          scenario
        )

        yield* db.addReceipt(sandbox, "Reset", request.requestId, request, reset)

        yield* db.addReceipt(
          other,
          "Scenario",
          request.requestId,
          { ...request, sandbox: other, scenario: "success", count: 1 },
          { ...scenario, sandbox: other }
        )

        const snapshot = Effect.forEach(
          [
            db.tables.sandboxes,
            db.tables.jobs,
            db.tables.payloads,
            db.tables.associations,
            db.tables.admission,
            db.tables.receipts,
            db.tables.ledger,
            `"${db.schema}"."command_audit"`
          ],
          db.snapshot
        )

        const before = yield* snapshot
        let kicks = 0

        yield* db.runApp(
          Effect.gen(function* () {
            const app = yield* Application
            const access = yield* app.authenticate(Redacted.make(credential))
            expect(yield* app.scenarioReceipt(access, request)).toEqual(scenario)
            expect(yield* app.resetReceipt(access, request)).toEqual(reset)
            const missing = { ...request, requestId: "missing" }

            expect(yield* app.scenarioReceipt(access, missing)).toEqual({
              ...missing,
              _tag: "OutcomeUnknown"
            })

            expect(yield* app.resetReceipt(access, missing)).toEqual({
              previous: sandbox,
              requestId: missing.requestId,
              _tag: "OutcomeUnknown"
            })

            expect(yield* Effect.result(app.scenarioReceipt(access, { ...request, sandbox: other }))).toEqual(
              Result.fail(expect.objectContaining({ code: "not-found" }))
            )

            expect(
              yield* Effect.result(
                app.resetReceipt(access, {
                  ...request,
                  sandbox: { ...current, generation: 3 }
                })
              )
            ).toEqual(Result.fail(expect.objectContaining({ code: "stale-generation" })))
          }),
          Effect.sync(() => {
            kicks++
          })
        )

        expect(yield* snapshot).toEqual(before)
        expect(kicks).toBe(0)

        yield* db.runApp(
          Effect.gen(function* () {
            const app = yield* Application
            const access = yield* app.authenticate(Redacted.make(credential))

            yield* db.client.unsafe(`UPDATE ${db.tables.sandboxes} SET expires_at=1 WHERE sandbox_id=$1`, [
              sandbox.sandboxId
            ])

            expect(yield* Effect.result(app.scenarioReceipt(access, request))).toEqual(
              Result.fail(expect.objectContaining({ code: "sandbox-expired" }))
            )
          })
        )
      })
    ),
  35_000
)

pgTest(
  "bounds signed history cursors without changing keyset order or exposing another scope",
  () =>
    withDatabase((db) =>
      Effect.gen(function* () {
        yield* db.accessSandbox(sandbox)
        yield* db.addSandbox(other, "unrelated-history")
        const jobId = makeJobId(crypto.randomUUID())
        yield* db.addJob(jobId, sandbox)
        // One worst-case JSON expansion, one mixed Unicode/escape case and an old anchor.
        const wide = "\u0001".repeat(128)
        const mixed = "界".repeat(89) + "\u0002".repeat(31) + '%0a"\\:🙂'
        const ids = [wide, "ascii", mixed]

        for (const requestId of [wide, "ascii"]) {
          const command = {
            sandbox,
            requestId,
            jobId,
            action: "cancel",
            expectedState: "Pending",
            expectedLifecycleVersion: 0
          }

          yield* db.addReceipt(sandbox, "Operator", requestId, command, {
            _tag: "Committed",
            sandbox,
            requestId,
            action: "cancel",
            sourceJobId: jobId,
            sourceState: "Pending",
            sourceLifecycleVersion: 0,
            resultJobId: jobId,
            resultState: "Cancelled",
            resultLifecycleVersion: 1,
            observedAt: timestamp
          })
        }

        yield* db.client.unsafe(
          `INSERT INTO "${db.schema}"."job_problems" (sandbox_id,generation,root_job_id,problem)
           VALUES ($1,$2,$3,$4::jsonb)`,
          [
            sandbox.sandboxId,
            sandbox.generation,
            jobId,
            JSON.stringify({
              rootJobId: jobId,
              state: "Open",
              version: 0,
              updatedAt: timestamp,
              activeSuccessorJobId: null,
              outcomeKnowledge: "Unknown",
              resolution: null
            })
          ]
        )

        yield* db.client.unsafe(
          `INSERT INTO "${db.schema}"."repair_audit" (sandbox_id,generation,root_job_id,identity,action,observed_at,fact)
           VALUES ($1,$2,$3,$4,'corrected-redrive',$5,$6::jsonb)`,
          [
            sandbox.sandboxId,
            sandbox.generation,
            jobId,
            mixed,
            timestamp,
            JSON.stringify({
              _tag: "Operator",
              requestId: mixed,
              action: "corrected-redrive",
              sourceJobId: jobId,
              resultJobId: makeJobId(crypto.randomUUID()),
              observedAt: timestamp
            })
          ]
        )

        yield* db.addReceipt(
          other,
          "Operator",
          "foreign",
          {},
          {
            _tag: "Committed",
            action: "cancel",
            sourceJobId: jobId,
            resultJobId: jobId,
            observedAt: timestamp
          }
        )

        const query = { sandbox, jobId, limit: 1 }

        const first = yield* db.runApp(
          Effect.gen(function* () {
            const app = yield* Application
            const access = yield* app.authenticate(Redacted.make(credential))
            const detail = yield* app.detail(access, { sandbox, jobId })

            expect(
              detail.history.items.map((row) => (row._tag === "Operator" ? row.requestId : row._tag))
            ).toEqual([...ids, "Snapshot"])

            const first = yield* app.history(access, query)
            expect(first.items).toMatchObject([{ requestId: wide }])
            expect(first.nextCursor).not.toBeNull()
            expect(first.nextCursor!.length).toBeLessThanOrEqual(1024)

            return first.nextCursor!
          })
        )

        // A compact anchor still works after its retained fact disappears.
        yield* db.client.unsafe(`DELETE FROM ${db.tables.receipts} WHERE request_id=$1`, [wide])

        const key = yield* Effect.promise(() =>
          crypto.subtle.importKey(
            "raw",
            new Uint8Array(32).fill(0xcd),
            { name: "HMAC", hash: "SHA-256" },
            false,
            ["sign", "verify"]
          )
        )

        const old = yield* Cursor.make(key).encode({
          version: 2,
          view: "history",
          sandbox,
          jobId,
          after: "000000000000010:ascii:cancel"
        })

        yield* db.runApp(
          Effect.gen(function* () {
            const app = yield* Application
            const access = yield* app.authenticate(Redacted.make(credential))
            const second = yield* app.history(access, { ...query, cursor: first })
            expect(second.items).toMatchObject([{ requestId: "ascii" }])
            expect(second.nextCursor).toBe(old)
            const third = yield* app.history(access, { ...query, cursor: old })
            expect(third.items).toMatchObject([{ requestId: mixed }])
            expect(third.nextCursor).not.toBeNull()

            const last = yield* app.history(access, {
              ...query,
              cursor: third.nextCursor!
            })

            expect(last.items.map((row) => row._tag)).toEqual(["Snapshot"])
            expect(last.nextCursor).toBeNull()

            expect(
              yield* Effect.result(
                app.history(access, {
                  ...query,
                  jobId: makeJobId(crypto.randomUUID()),
                  cursor: first
                })
              )
            ).toEqual(Result.fail(expect.objectContaining({ code: "invalid-request" })))
          })
        )
      })
    ),
  35_000
)

pgTest(
  "backfills only canonical scoped legacy evidence, reporting skipped rows without their contents",
  () =>
    withDatabase(
      (db) =>
        Effect.gen(function* () {
          yield* db.accessSandbox(sandbox)
          yield* db.addSandbox(other, "unrelated-backfill")

          const legacy = Array.from({ length: 58 }, (_, index) =>
            makeJobId(`legacy-${String(index).padStart(2, "0")}`)
          )

          const valid = yield* Codec.encodeJobPayload(Definitions.Payload, payload)

          const wrongGeneration = yield* Codec.encodeJobPayload(Definitions.Payload, {
            ...payload,
            sandbox: { ...sandbox, generation: 2 }
          })

          yield* db.client.withTransaction(
            Effect.gen(function* () {
              for (const [index, id] of legacy.entries()) {
                const scope = index === 51 ? other : sandbox

                yield* db.addJob(
                  id,
                  scope,
                  index === 52
                    ? { ...related, syntheticOrderId: "demo-order-b" }
                    : index === 55
                      ? { ...related, syntheticTenant: "demo-tenant-b" }
                      : related,
                  index === 57
                    ? { ...definitions.catalogFor(definitions.WelcomeEmail), version: 2 }
                    : undefined
                )

                if (index !== 53) {
                  const bytes = index === 50 ? wrongGeneration : valid

                  yield* db.client.unsafe(`INSERT INTO ${db.tables.payloads} VALUES ($1,1,$2,$3)`, [
                    id,
                    Buffer.from(bytes.payloadBytes),
                    Buffer.from(index === 54 ? new Uint8Array([0]) : bytes.semanticProjectionBytes)
                  ])
                }
              }
            })
          )

          const logs: unknown[] = []

          const hook = Migrations.backfillSyntheticTenants(db.schema).pipe(
            Effect.provideService(SqlClient, db.client),
            Effect.provideService(Definitions.Definitions, definitions),
            Effect.provide(
              Logger.layer([
                Logger.make((entry) => {
                  logs.push({
                    message: entry.message,
                    annotations: entry.fiber.getRef(References.CurrentLogAnnotations),
                    reasons: entry.cause.reasons
                  })
                })
              ])
            )
          )

          const payloadsBefore = yield* db.snapshot(db.tables.payloads)
          const associationsBefore = yield* db.snapshot(db.tables.associations)

          expect(
            Result.isFailure(
              yield* Effect.result(
                db.client.withTransaction(hook.pipe(Effect.andThen(Effect.fail("synthetic setup rollback"))))
              )
            )
          ).toBe(true)

          expect(yield* db.snapshot(db.tables.associations)).toEqual(associationsBefore)
          logs.length = 0
          yield* db.client.withTransaction(db.applyMigrations(5, 7).pipe(Effect.andThen(hook)))

          expect(logs).toEqual([
            {
              message: ["Synthetic tenant backfill skipped invalid or missing evidence"],
              annotations: { skipped: 6 },
              reasons: []
            }
          ])

          const rows = yield* db.client.unsafe<{ job_id: string; relations: object }>(
            `SELECT job_id,relations FROM ${db.tables.associations} ORDER BY job_id`
          )

          expect(rows).toEqual(
            legacy.map((job_id, index) => ({
              job_id,
              relations:
                index < 50 || index === 56
                  ? { ...related, syntheticTenant: "demo-tenant-a" }
                  : index === 52
                    ? { ...related, syntheticOrderId: "demo-order-b" }
                    : index === 55
                      ? { ...related, syntheticTenant: "demo-tenant-b" }
                      : related
            }))
          )

          expect(yield* db.snapshot(db.tables.payloads)).toEqual(payloadsBefore)
          const after = yield* db.snapshot(db.tables.associations)
          yield* db.client.withTransaction(hook)
          expect(yield* db.snapshot(db.tables.associations)).toEqual(after)
        }),
      5
    ),
  35_000
)

pgTest(
  "migrates a scoped historical redrive without rewriting its exact receipt",
  () =>
    withDatabase(
      (db) =>
        Effect.gen(function* () {
          expect(
            Migrations.migrations("public")
              .slice(4)
              .map((migration) => migration.checksum)
          ).toEqual([
            "60111cc9f33e3b55627e0e72b9bcf5c924a03846d5d38e9e5aff0a92cc069096",
            "f89633fbd9a970f8461aff9b33add250392b94217b140c02a83c056fb39a9fe4",
            "d8e505f2bc2eaebc625583eafda805564ada0ae31af332c130332351ba81ea7a"
          ])

          yield* db.accessSandbox(sandbox)
          const sourceJobId = makeJobId(crypto.randomUUID())
          const resultJobId = makeJobId(crypto.randomUUID())
          yield* db.addJob(sourceJobId, sandbox)
          yield* db.addJob(resultJobId, sandbox)

          yield* db.client.unsafe(`UPDATE ${db.tables.jobs} SET state='Dead',completed_at=$2 WHERE id=$1`, [
            sourceJobId,
            timestamp
          ])

          const requestId = "historical-redrive"

          const command = {
            sandbox,
            requestId,
            action: "redrive",
            jobId: sourceJobId,
            expectedState: "Dead",
            expectedLifecycleVersion: 0,
            confirmDuplicateEffects: true
          }

          const result = {
            _tag: "Committed",
            sandbox,
            requestId,
            action: "redrive",
            sourceJobId,
            sourceState: "Dead",
            sourceLifecycleVersion: 0,
            resultJobId,
            resultState: "Pending",
            resultLifecycleVersion: 0,
            observedAt: timestamp
          }

          yield* db.addReceipt(sandbox, "Operator", requestId, command, result)

          yield* db.client.unsafe(
            `INSERT INTO "${db.schema}"."operator_redrives"
             (sandbox_id,generation,request_id,source_job_id,source_state,source_lifecycle_version,successor_job_id,observed_at)
             VALUES ($1,$2,$3,$4,'Dead',0,$5,$6)`,
            [sandbox.sandboxId, sandbox.generation, requestId, sourceJobId, resultJobId, timestamp]
          )

          const snapshot = Effect.forEach(
            [db.tables.admission, db.tables.receipts, db.tables.associations],
            db.snapshot
          )

          const before = yield* snapshot

          const changeTime = (time: number) =>
            db.client.unsafe(`UPDATE "${db.schema}"."operator_redrives" SET observed_at=$1`, [time])

          const audit = db.client.unsafe(Migrations.auditRedriveTimes(db.schema))
          yield* changeTime(timestamp - 1)
          expect(yield* audit).toEqual([{ mismatches: 1n }])
          expect((yield* Effect.result(db.migrate(5, 7)))._tag).toBe("Failure")
          expect(yield* snapshot).toEqual(before)
          yield* changeTime(timestamp)
          expect(yield* audit).toEqual([{ mismatches: 0n }])
          yield* db.migrate(5, 7)
          expect(yield* snapshot).toEqual(before)

          const [row] = yield* db.client.unsafe(
            `SELECT problem FROM "${db.schema}"."job_problems" WHERE sandbox_id=$1 AND generation=$2`,
            [sandbox.sandboxId, sandbox.generation]
          )

          expect(row).toEqual({
            problem: {
              rootJobId: sourceJobId,
              activeSuccessorJobId: resultJobId,
              state: "InProgress",
              outcomeKnowledge: "Unknown",
              updatedAt: timestamp,
              version: 1,
              resolution: null
            }
          })

          yield* db.runApp(
            Effect.gen(function* () {
              const app = yield* Application
              const access = yield* app.authenticate(Redacted.make(credential))
              expect(yield* app.receipt(access, { sandbox, requestId })).toEqual(result)

              const found = yield* app.problems(access, {
                sandbox,
                filters: { search: sourceJobId, needsAttention: true },
                limit: 20
              })

              expect(found).toMatchObject({
                filteredTotal: 1,
                failureCounts: [],
                items: [{ problem: { rootJobId: sourceJobId }, representative: { jobId: resultJobId } }]
              })
            })
          )

          expect(yield* snapshot).toEqual(before)

          yield* db.client.unsafe(
            `UPDATE "${db.schema}"."job_problems" SET problem=jsonb_set(problem,'{updatedAt}',to_jsonb($1::bigint))`,
            [timestamp + 10]
          )

          yield* changeTime(timestamp + 1)
          const problems = db.snapshot(`"${db.schema}"."job_problems"`)
          const latest = yield* problems
          expect(yield* audit).toEqual([{ mismatches: 1n }])
          expect(yield* problems).toEqual(latest)
          expect(yield* snapshot).toEqual(before)
        }),
      5
    ),
  35_000
)
