import assert from "node:assert/strict"
import { test } from "node:test"
import * as Postgres from "../../qualification/DisposablePostgres.ts"
import * as Support from "./Support.ts"

void test("plan is inert and soak defaults retain real library policy", () => {
  const options = Support.parseOptions([])
  assert.equal(options.run, false)
  assert.equal(options.durationSeconds, 1800)
  assert.equal(options.churnEvery, 10)
  assert.equal(options.workers, 3)
  assert.equal(Support.parseOptions(["--run", "--smoke"]).durationSeconds, 12)
})

void test("reject unbounded runs, foreign database arguments and unpinned images", () => {
  for (const args of [
    ["--duration", "0"],
    ["--rate", "NaN"],
    ["--workers", "99"],
    ["--duration", "7200", "--rate", "1000"],
    ["--image", "postgres:latest"],
    ["--database-url", "postgres://production"],
    ["--duration", "Infinity"]
  ]) {
    assert.throws(() => Support.parseOptions(args))
  }
})

void test("arrivals skip missed slots without a catch-up burst", () => {
  assert.deepEqual(Support.nextArrival(0, 0, 0, 4, 100, -1), { slot: 0, due: 0, missed: 0 })
  assert.deepEqual(Support.nextArrival(210, 0, 0, 4, 100, 0), { slot: 5, due: 200, missed: 4 })
  assert.deepEqual(Support.nextArrival(10, 0, 1, 4, 100, -1), { slot: 0, due: 10, missed: 0 })
})

void test("histograms and counters are bounded aggregate measurements", () => {
  const measurements = new Support.Measurements()
  measurements.count("enqueue.Inserted", 10)

  for (let n = 0; n < 100; n++) {
    measurements.record("claim.Claimed", n)
  }

  const result = measurements.snapshot()
  const claim = result.latencyMillis["claim.Claimed"]
  assert(claim)
  assert.equal(claim.count, 100)
  assert.ok(claim.p99 >= 98)
  assert.equal(measurements.histograms.size, 1)

  assert.deepEqual(
    Support.rates(
      { elapsedMillis: 0, counters: {} },
      {
        elapsedMillis: 2000,
        counters: {
          "enqueue.Inserted": 10,
          "completed.Applied": 8,
          "producer.missedSlots": 2
        }
      }
    ),
    {
      seconds: 2,
      insertedPerSecond: 5,
      confirmedCompletedPerSecond: 4,
      missedArrivalSlots: 2
    }
  )
})

void test("container target must have exact owner label and loopback binding", () => {
  const labels = { "effect-jobs.soak.owner": "mine" }
  const binding = { HostIp: "127.0.0.1", HostPort: "49152" }
  Postgres.verifyOwner(labels, labels)
  assert.throws(() => Postgres.verifyOwner(labels, { "effect-jobs.soak.owner": "someone-else" }))
  assert.throws(() => Postgres.verifyOwner({}, labels))
  assert.throws(() => Postgres.verifyOwner(labels, {}))
  assert.deepEqual(Postgres.verifyBinding({ "5432/tcp": [binding] }), { "5432/tcp": [binding] })
  assert.throws(() => Postgres.verifyBinding({ "5432/tcp": [binding, binding] }))
  assert.throws(() => Postgres.verifyBinding({ "5432/tcp": [{ ...binding, HostIp: "0.0.0.0" }] }))
  assert.throws(() => Postgres.verifyBinding({ "5432/tcp": [{ ...binding, HostPort: "65536" }] }))
})

void test("health checks reject lost work, failed operations, missing cleanup and broken accounting", () => {
  const healthy = () => ({
    counters: {
      "producer.offered": 100,
      "enqueue.Inserted": 100,
      "completed.Applied": 100,
      "cleanup.rows": 10
    },
    durable: [{ state: "Completed", count: 190 }],
    history: 100,
    orphanPayloads: 0,
    options: { history: 100, durationSeconds: 60, churnRetentionSeconds: 30 }
  })

  assert.ok(Object.values(Support.healthChecks(healthy())).every(Boolean))
  const lost = healthy()
  lost.counters["completed.Applied"]--
  assert.equal(Support.healthChecks(lost).allInsertedCompleted, false)
  const missedInsert = healthy()
  missedInsert.counters["enqueue.Inserted"]--
  assert.equal(Support.healthChecks(missedInsert).allOfferedInserted, false)

  for (const operation of ["claim.Unknown", "finalize.Failure", "drain.Backoff"]) {
    const bad = healthy()

    assert.equal(
      Support.healthChecks({ ...bad, counters: { ...bad.counters, [operation]: 1 } }).noOperationFailures,
      false
    )
  }

  const noCleanup = healthy()
  noCleanup.counters["cleanup.rows"] = 0
  assert.equal(Support.healthChecks(noCleanup).cleanupExercised, false)
  const corrupt = healthy()
  corrupt.durable[0]!.count--
  assert.equal(Support.healthChecks(corrupt).accounting, false)
  const history = healthy()
  history.history--
  assert.equal(Support.healthChecks(history).historyPreserved, false)
  const active = healthy()
  active.durable.push({ state: "Active", count: 1 })
  assert.equal(Support.healthChecks(active).onlyCompletedRemain, false)
  const orphan = healthy()
  orphan.orphanPayloads = 1
  assert.equal(Support.healthChecks(orphan).noOrphanPayloads, false)
  assert.equal(Support.healthChecks({ ...healthy(), counters: {} }).allOfferedInserted, false)
})
