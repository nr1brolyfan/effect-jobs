import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Duration, Effect, Exit, Schema, Scope } from "effect"
import * as Job from "effect-jobs/Job"
import { JobEnqueue } from "effect-jobs/JobEnqueue"
import * as Lifecycle from "effect-jobs/JobLifecycle"
import * as Policy from "effect-jobs/JobPolicy"
import * as Producer from "effect-jobs/JobProducer"
import * as Queue from "effect-jobs/JobQueue"
import * as Testing from "effect-jobs/testing"
import { claim, database, producerLayer, release, sqliteLayer } from "./Driver.js"
import { delivery } from "./Delivery.js"

const definitions = Effect.runSync(
  Effect.gen(function* () {
    const queue = yield* Queue.make("reports")
    const report = yield* Job.make({ name: "report.generate", payload: Schema.String })
    const producer = yield* Producer.make("report.request").pipe(
      Producer.withSlot("generate", report, { queue })
    )
    return {
      producer,
      catalog: { queue: queue.name, name: report.name, version: report.version }
    }
  })
)

const request = () => ({
  queue: definitions.catalog.queue,
  supportedCatalog: [definitions.catalog],
  leaseToken: crypto.randomUUID()
})

if (process.argv[2] === "--claim") {
  const [, , , filename, ready] = process.argv
  assert(filename && ready)
  const scope = Scope.makeUnsafe()
  try {
    const db = await Effect.runPromise(database(filename).pipe(Scope.provide(scope)))
    writeFileSync(ready, "")
    await Bun.stdin.text()
    const result = await Effect.runPromise(claim(db)(request()))
    console.log(result._tag)
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void))
  }
} else {
  const directory = mkdtempSync(join(tmpdir(), "effect-jobs-bun-sqlite-"))
  const filename = join(directory, "jobs.sqlite")
  const children: Array<ReturnType<typeof startClaim>> = []
  function startClaim(ready: string) {
    return Bun.spawn([process.execPath, import.meta.path, "--claim", filename, ready], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit"
    })
  }
  try {
    // #region contract
    const file = join(directory, "contract.sqlite")
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const db = yield* database(file)
          yield* Testing.checkStorage.pipe(Effect.provide(sqliteLayer(db)))
        })
      )
    )
    // #endregion contract
    // #region swap
    const inMemory = delivery.pipe(Effect.provide(Testing.memoryLayer))
    const deliver = Effect.scoped(
      Effect.gen(function* () {
        const db = yield* database(file)
        return yield* delivery.pipe(Effect.provide(sqliteLayer(db)))
      })
    )
    // #endregion swap
    const expected = {
      delivered: ["invoice-42"],
      receipts: ["Applied"]
    }
    assert.deepEqual(await Effect.runPromise(inMemory), expected)
    assert.deepEqual(await Effect.runPromise(deliver), expected)
    assert.deepEqual(await Effect.runPromise(deliver), { delivered: [], receipts: [] })
    const scope = Scope.makeUnsafe()
    try {
      const db = await Effect.runPromise(database(filename).pipe(Scope.provide(scope)))
      const insert = (
        operationId: string,
        payload: string,
        policy = Policy.defaultPolicy
      ) =>
        definitions.producer
          .enqueueStandalone({ slot: "generate", operationId, payload, policy })
          .pipe(Effect.provide(producerLayer(db)))
      const first = await Effect.runPromise(insert("one", "sales"))
      assert.equal(first._tag, "Inserted")

      const policyWithReserve = (reserve: number) =>
        Effect.runSync(
          Policy.make({
            leaseDuration: Duration.millis(1000 + reserve),
            attemptTimeout: Duration.millis(1000)
          })
        )
      const tooShort = policyWithReserve(249)
      const duplicate = await Effect.runPromise(insert("one", "sales", tooShort))
      assert.deepEqual(duplicate, { _tag: "AlreadyPresent", jobId: first.jobId })
      const conflict = await Effect.runPromise(Effect.flip(insert("one", "different")))
      assert.equal(conflict._tag, "JobIntegrityConflict")
      const incompatible = await Effect.runPromise(
        Effect.flip(insert("two", "sales", tooShort))
      )
      assert.equal(incompatible._tag, "JobPolicyIncompatible")

      db.exec("BEGIN")
      try {
        const rejected = await Effect.runPromise(
          Effect.gen(function* () {
            const service = yield* JobEnqueue
            return yield* Effect.flip(
              service.enqueueStandalone(Effect.die("must not prepare"))
            )
          }).pipe(Effect.provide(producerLayer(db)))
        )
        assert.equal(rejected._tag, "JobPersistenceError")
        assert.equal(rejected.reason, "active-transaction")
        assert.equal(rejected.commitKnowledge, "NotCommitted")
      } finally {
        db.exec("ROLLBACK")
      }

      // A deferred integrity check rejects COMMIT after the native callback returns.
      db.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE parent (id INTEGER PRIMARY KEY);
        CREATE TABLE child (id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER reject_commit AFTER INSERT ON jobs
        WHEN NEW.operationId = 'commit-rejected'
        BEGIN INSERT INTO child VALUES (42); END;
      `)
      const failedCommit = await Effect.runPromise(
        Effect.flip(insert("commit-rejected", "sales"))
      )
      assert.equal(failedCommit._tag, "JobPersistenceError")
      assert.equal(failedCommit.commitKnowledge, "Unknown")
      assert.equal(db.inTransaction, false)
      assert.equal(
        db.query("SELECT id FROM jobs WHERE operationId = 'commit-rejected'").get(),
        null
      )

      const unsupported = await Effect.runPromise(
        claim(db)({
          ...request(),
          supportedCatalog: [
            { ...definitions.catalog, version: definitions.catalog.version + 1 }
          ]
        })
      )
      assert.equal(unsupported._tag, "Empty")

      const sqliteNow = db.query<{ now: number }, []>(
        "SELECT CAST(round(unixepoch('subsec') * 1000) AS INTEGER) AS now"
      )
      const beforeRace = sqliteNow.get()?.now
      assert(beforeRace)
      const readyFiles = [join(directory, "first.ready"), join(directory, "second.ready")]
      children.push(...readyFiles.map(startClaim))
      const deadline = performance.now() + 5000
      while (!readyFiles.every(existsSync)) {
        assert(
          performance.now() < deadline,
          "both independent Bun processes must be ready"
        )
        await Bun.sleep(5)
      }
      db.exec("BEGIN IMMEDIATE")
      try {
        for (const child of children) {
          child.stdin.end()
        }
        await Bun.sleep(50)
      } finally {
        db.exec("ROLLBACK")
      }
      const outcomes = await Promise.all(
        children.map(async (child) => {
          const output = await new Response(child.stdout).text()
          assert.equal(await child.exited, 0)
          return output.trim()
        })
      )
      assert.deepEqual(outcomes.sort(), ["Claimed", "Empty"])

      // Read the winning lease from the file and let another owner claim after release.
      const stored = db
        .query<{ snapshot: string }, [string]>("SELECT snapshot FROM jobs WHERE id = ?")
        .get(first.jobId)
      assert(stored)
      const active = Schema.decodeSync(Schema.fromJsonString(Lifecycle.JobSnapshot))(
        stored.snapshot
      )
      const afterRace = sqliteNow.get()?.now
      assert(afterRace && active.updatedAt >= beforeRace && active.updatedAt <= afterRace)
      const owner = Effect.runSync(Effect.fromResult(Lifecycle.ownershipOf(active)))
      assert.equal(
        active.policy.leaseDurationMillis,
        Policy.defaultPolicy.leaseDurationMillis
      )
      assert.equal(
        owner.leaseExpiresAt - active.updatedAt,
        active.policy.leaseDurationMillis
      )
      assert.equal(Lifecycle.isOwned(active, owner, owner.leaseExpiresAt - 1), true)
      assert.equal(Lifecycle.isOwned(active, owner, owner.leaseExpiresAt), false)
      assert.equal(
        (await Effect.runPromise(release(db)(owner, "BeforeExecution")))._tag,
        "Applied"
      )

      const reclaimed = await Effect.runPromise(claim(db)(request()))
      assert.equal(reclaimed._tag, "Claimed")
      assert.equal(reclaimed.claim.snapshot.finalizedAttempts, 0)
      assert.notEqual(reclaimed.claim.ownership.leaseToken, owner.leaseToken)
      const stale = await Effect.runPromise(
        Effect.flip(release(db)(owner, "BeforeExecution"))
      )
      assert.equal(stale._tag, "JobOwnershipLost")
      const wrongVersion = {
        ...reclaimed.claim.ownership,
        lifecycleVersion: owner.lifecycleVersion
      }
      assert.equal(
        (
          await Effect.runPromise(
            Effect.flip(release(db)(wrongVersion, "BeforeExecution"))
          )
        )._tag,
        "JobOwnershipLost"
      )

      const exact = await Effect.runPromise(
        insert("two", "sales", policyWithReserve(250))
      )
      assert.equal(exact._tag, "Inserted")
      const original = request()
      const unknown = await Effect.runPromise(claim(db)(original))
      assert.equal(
        unknown._tag,
        "Unknown",
        "elapsed response time consumes the exact initial reserve"
      )
      assert.equal(
        db
          .query<{ leaseToken: string }, [string]>(
            "SELECT leaseToken FROM jobs WHERE id = ?"
          )
          .get(exact.jobId)?.leaseToken,
        original.leaseToken
      )
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void))
    }
    const count = await Effect.runPromise(
      Effect.scoped(
        Effect.map(
          database(filename),
          (db) =>
            db.query<{ count: number }, []>("SELECT count(*) AS count FROM jobs").get()
              ?.count
        )
      )
    )
    assert.equal(count, 2)
    console.log(
      "PASS: standalone dedup/conflict, admission and response reserve, competing Bun processes, fenced release, stale ownership, file reopen"
    )
  } finally {
    for (const child of children) {
      if (child.exitCode === null) {
        child.kill()
      }
      await child.exited
    }
    rmSync(directory, { recursive: true, force: true })
  }
}
