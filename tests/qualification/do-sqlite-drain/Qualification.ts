import assert from "node:assert/strict"
import childProcess from "node:child_process"
import { once } from "node:events"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { mock, test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import * as Schema from "effect/Schema"
import * as Native from "../do-sqlite-atomicity/Native.ts"
import { Row } from "../do-sqlite-jobstore/Row.ts"

const packed = process.env.JOBS_DO_SQLITE_FLOW_PACKED_CONSUMER
const deadlineMs = 5000
const bounded = Native.deadline(deadlineMs)
const { script, inputs } = await Native.bundleWorker(import.meta.dirname, deadlineMs, packed)

const JobId = Schema.Struct({ jobId: Schema.String })
const Jobs = Schema.Array(Schema.Struct({ jobId: Schema.String, state: Schema.String }))
const Drain = Schema.Struct({ _tag: Schema.String, claimed: Schema.Int, recovered: Schema.Int })
const Drained = Schema.Struct({ value: Drain })

const PackedRows = {
  jobs: Jobs,
  roots: Schema.Array(Schema.Struct({ parentJobId: Schema.String, phase: Schema.String })),
  edges: Schema.Array(
    Schema.Struct({ childJobId: Schema.String, outcome: Schema.String.pipe(Schema.NullOr) })
  ),
  calls: Schema.Array(Schema.Unknown)
}

const PackedState = Schema.Struct({
  ...PackedRows,
  epoch: Schema.String,
  requests: Schema.Array(Schema.Unknown)
})

type Snapshot = typeof Snapshot.Type

const Snapshot = Schema.Struct({
  ...PackedRows,
  alarms: Schema.Array(
    Schema.Struct({
      epoch: Schema.String,
      firedAt: Schema.Int,
      repairAt: Schema.Int,
      children: Schema.Int,
      parents: Schema.Int
    })
  ),
  cuts: Schema.Array(Schema.Struct({ epoch: Schema.String, repairAt: Schema.Int, jobId: Schema.String }))
})

type Observation = typeof Observation.Type

const Observation = Schema.Struct({
  drain: Drain,
  counters: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      count: Schema.Int,
      attributes: Schema.Record(Schema.String, Schema.String)
    })
  ),
  barriers: Schema.Array(Schema.Struct({ calls: Schema.Int }))
})

const Observed = Schema.Struct({ value: Observation })

const Progress = Schema.Struct({
  phase: Schema.String,
  state: Schema.String,
  settled: Schema.Int,
  children: Schema.Array(Schema.Struct({ state: Schema.String }))
})

type Method = "GET" | "POST"
interface Request {
  (method: Method, path: string): Promise<unknown>
  <S extends Schema.Constraint>(method: Method, path: string, schema: S, body?: unknown): Promise<S["Type"]>
}
interface Fixture {
  request: Request
  restart: () => Promise<void>
  stop: () => Promise<void>
  crash: () => Promise<void>
  resourcePersistencePath: string
}

// Keep every field for exact comparisons, including unmodeled SQLite columns.
const checked = <S extends Schema.Constraint>(schema: S, value: unknown, label: string): S["Type"] => {
  assert(Schema.is(schema)(value), `Unexpected ${label}: ${JSON.stringify(value)}`)

  return value
}

const registerPackedBoundaryTests = () => {
  const transitions = (observed: Observation) =>
    observed.counters
      .filter((counter) => counter.id === "effect_jobs_transition_total")
      .map((counter) => [counter.attributes, counter.count])

  const operation = (observed: Observation, name: string, phase: string) =>
    observed.counters
      .filter((counter) => counter.id === "effect_jobs_operation_total")
      .filter(
        (counter) =>
          counter.attributes["jobs.operation"] === name && counter.attributes["jobs.phase"] === phase
      )
      .map((counter) => [counter.attributes["jobs.result"], counter.count])

  const waitUntilDue = async (request: Request, jobId: string) => {
    const deadline = performance.now() + deadlineMs

    do {
      const due = await request("GET", "/flow/due", Schema.Array(JobId))

      if (due.some((job) => job.jobId === jobId)) {
        return
      }

      await delay(15)
    } while (performance.now() < deadline)

    assert.fail(`SQLite did not observe job ${jobId} as due`)
  }

  const parkedFlow = async (request: Request) => {
    await request("POST", "/flow/migrate")
    const root = (await request("POST", "/flow/replay", Schema.Struct({ value: JobId }))).value.jobId
    await waitUntilDue(request, root)
    const published = (await request("POST", "/flow/observe-parent", Observed)).value
    assert.equal(published.drain.claimed, 1)
    assert.deepEqual(transitions(published), [], "publication has no eligible state label")
    const waiting = await request("GET", "/flow/state", PackedState)
    assert.equal(waiting.roots[0]?.phase, "WaitingChildren")
    assert(waiting.edges[0])
    const child = waiting.edges[0].childJobId
    await waitUntilDue(request, child)

    return { root, child, waiting }
  }

  void test("packed SQLite flow never dispatches a claim whose reconciliation barrier also fails", async () => {
    await withJobs(async (fixture) => {
      const { request } = fixture
      const { child, waiting } = await parkedFlow(request)
      const observed = (await request("POST", "/flow/observe-child?drop=2&drop=3", Observed)).value

      assert.deepEqual(observed.barriers, [
        { ordinal: 1, calls: 1, dropped: false },
        { ordinal: 2, calls: 1, dropped: true },
        { ordinal: 3, calls: 1, dropped: true }
      ])

      assert.deepEqual(observed.drain, {
        _tag: "Backoff",
        phase: "reconciliation",
        recovered: 0,
        claimed: 0
      })

      assert.deepEqual(operation(observed, "claim", "reconciliation"), [["Unknown", 1]])
      const active = await request("GET", "/flow/state", PackedState)
      assert.deepEqual(active.calls, waiting.calls)
      assert.deepEqual(active.edges, waiting.edges)
      assert.equal(active.jobs.find((job) => job.jobId === child)?.state, "Active")
      assert.equal((await request("POST", "/flow/drain-children", Drained)).value.claimed, 0)
      assert.deepEqual(await request("GET", "/flow/state"), active)
    })
  })

  for (const finalAck of ["acknowledged", "reconciled", "unknown"]) {
    void test(`packed SQLite flow preserves ${finalAck} terminal settlement and never replays`, async () => {
      await withJobs(async (fixture) => {
        const { request, restart } = fixture
        const { root, child } = await parkedFlow(request)

        const query =
          finalAck === "acknowledged" ? "?drop=2" : finalAck === "reconciled" ? "?drop=3" : "?drop=3&drop=4"

        const observed = (await request("POST", `/flow/observe-child${query}`, Observed)).value
        assert.equal(observed.drain.claimed, 1)

        assert.deepEqual(
          transitions(observed),
          finalAck === "acknowledged" ? [[{ "jobs.state": "Completed" }, 1]] : []
        )

        assert.deepEqual(
          operation(observed, "claim", "reconciliation"),
          finalAck === "acknowledged" ? [["Owned", 1]] : []
        )

        if (finalAck === "acknowledged") {
          assert.deepEqual(
            observed.barriers.map((barrier) => barrier.calls),
            [1, 1, 1, 2]
          )
        }

        assert.deepEqual(
          operation(observed, "finalize", "reconciliation"),
          finalAck === "acknowledged" ? [] : [[finalAck === "reconciled" ? "Applied" : "Unknown", 1]]
        )

        const terminal = await request("GET", "/flow/state", PackedState)
        assert.deepEqual(terminal.edges, [{ childJobId: child, outcome: "Completed", result: '"42"' }])
        assert.deepEqual(terminal.roots, [{ parentJobId: root, phase: "Collect" }])

        assert.deepEqual(terminal.calls, [
          { stage: "fanOut", value: 21 },
          { stage: "child", value: 21 }
        ])

        const jobs = await request("GET", "/flow/lifecycle", Jobs)

        assert.deepEqual(
          jobs.find((job) => job.jobId === child),
          {
            jobId: child,
            state: "Completed",
            lifecycleVersion: 2,
            finalizedAttempts: 1,
            stalledCount: 0,
            leaseToken: null,
            lastFailureCode: null
          }
        )

        await restart()
        assert.equal((await request("POST", "/flow/drain-children", Drained)).value.claimed, 0)
        await waitUntilDue(request, root)
        assert.equal((await request("POST", "/flow/drain-parent", Drained)).value.claimed, 1)

        assert.deepEqual((await request("GET", "/flow/state", PackedState)).calls, [
          ...terminal.calls,
          { stage: "collect", value: 63 }
        ])
      })
    })
  }

  for (const mode of ["lifecycle", "expired", "link", "corrupt-link"]) {
    void test(`packed SQLite flow handles ${mode} corruption without inventing a result`, async () => {
      await withJobs(async (fixture) => {
        const { request } = fixture
        const { root, child, waiting } = await parkedFlow(request)

        if (mode === "expired") {
          const lost = (await request("POST", "/flow/observe-child?drop=2&drop=3", Observed)).value
          assert.equal(lost.drain.claimed, 0)
        }

        await request("POST", `/flow/corrupt-child?mode=${mode}`)
        const drained = (await request("POST", "/flow/observe-child", Observed)).value
        assert.equal(drained.drain.claimed, 0)
        const after = await request("GET", "/flow/state", PackedState)
        assert.deepEqual(after.calls, waiting.calls)

        if (mode === "link" || mode === "corrupt-link") {
          assert.equal(drained.drain._tag, "Backoff")
          assert.deepEqual(transitions(drained), [])
          assert.deepEqual(after, waiting)

          return
        }

        assert.equal(drained.drain.recovered, mode === "expired" ? 1 : 0)

        assert.deepEqual(transitions(drained), [
          [{ "jobs.state": "Isolated" }, 1],
          [{ "jobs.state": "Dead" }, 1]
        ])

        assert.deepEqual(after.roots, [{ parentJobId: root, phase: "JoinFailed" }])
        assert.deepEqual(after.edges, [{ childJobId: child, outcome: "Isolated", result: null }])
        const jobs = await request("GET", "/flow/lifecycle", Jobs)

        assert.deepEqual(
          jobs.find((job) => job.jobId === child),
          {
            jobId: child,
            state: "Isolated",
            lifecycleVersion: mode === "expired" ? 2 : 1,
            finalizedAttempts: 0,
            stalledCount: 0,
            leaseToken: null,
            lastFailureCode: null
          }
        )

        assert.equal(jobs.find((job) => job.jobId === root)?.state, "Dead")
      })
    })
  }
}

if (packed) {
  assert(
    inputs.some((path) => path === "node_modules/effect-jobs/dist/cloudflare/DurableObjectSqliteFlow.js")
  )

  assert(inputs.every((path) => path === "Worker.mts" || path.startsWith("node_modules/")))
}

const withJobs = async (run: (fixture: Fixture) => Promise<void>, options: { crashGate?: boolean } = {}) => {
  const { crashGate = false } = options
  const resourcePersistencePath = await mkdtemp(join(tmpdir(), "jobs-do-sqlite-drain-"))
  const recovered = Promise.withResolvers<void>()
  let ownedProcess: childProcess.ChildProcess | undefined
  let runtime: Native.Miniflare | undefined

  const stop = async () => {
    if (runtime !== undefined) {
      await bounded("workerd disposal", runtime.dispose())
      runtime = undefined
    }
  }

  const restart = async () => {
    await stop()

    runtime = new Native.Miniflare({
      ...Native.convertV4MiniflareOptions({
        name: "qualification-do-sqlite-drain",
        modules: true,
        script,
        compatibilityDate: Native.compatibilityDate,
        durableObjects: {
          ...(packed ? {} : { JOBS: { className: "Jobs", useSQLite: true } }),
          FLOWS: { className: "FlowProbe", useSQLite: true }
        },
        ...(crashGate
          ? {
              bindings: { CRASH_GATE: true },
              unsafeHandleRuntimeRestart: recovered.resolve
            }
          : {}),
        cf: false
      }),
      resourcePersistencePath
    })

    await bounded("workerd startup", runtime.ready)
  }

  const request: Request = (method: Method, path: string, schema?: Schema.Constraint, body?: unknown) =>
    bounded(
      path,
      (async () => {
        assert(runtime)

        const response = await runtime.dispatchFetch("http://qualification.local" + path, {
          method,
          signal: AbortSignal.timeout(deadlineMs),
          ...(body === undefined ? {} : { body: JSON.stringify(body) })
        })

        const text = await response.text()
        assert.equal(response.status, 200, text)

        const value: unknown = JSON.parse(text)

        return schema ? checked(schema, value, path) : value
      })()
    )

  try {
    if (crashGate) {
      // Capture the child started by this Miniflare boot, never search the host's PIDs.
      const spawn = childProcess.spawn

      const hook = mock.method(
        childProcess,
        "spawn",
        (command: string, args: readonly string[], options: childProcess.SpawnOptions) => {
          const child = spawn(command, args, options)

          if (command === Native.workerdBinary && args[0] === "serve") {
            assert.equal(ownedProcess, undefined)
            ownedProcess = child
          }

          return child
        }
      )

      try {
        await restart()
        assert(ownedProcess?.pid, "pinned Miniflare must spawn the expected workerd binary")
      } finally {
        hook.mock.restore()
      }
    } else {
      await restart()
    }

    const crash = async () => {
      assert(ownedProcess?.pid && ownedProcess.exitCode === null && ownedProcess.signalCode === null)
      const exit = once(ownedProcess, "exit")
      assert(ownedProcess.kill("SIGKILL"))
      assert.deepEqual(await bounded("workerd process exit", exit), [null, "SIGKILL"])
      await bounded("Miniflare crash restart", recovered.promise)
    }

    await run({ request, restart, stop, resourcePersistencePath, crash })
  } finally {
    try {
      await stop()
    } finally {
      await bounded(
        "temporary storage cleanup",
        rm(resourcePersistencePath, { recursive: true, force: true })
      )
    }
  }
}

const readPackedFlow = async (resourcePersistencePath: string) => {
  const directory = join(resourcePersistencePath, "do")

  const files = (await readdir(directory, { recursive: true })).filter((path) =>
    /(?:^|[/\\])[a-f0-9]{64}\.sqlite$/.test(path)
  )

  assert.equal(files.length, 1, "expected one SQLite object on the pinned local host")
  assert(files[0])
  const filename = join(directory, files[0])

  // Independent coherent snapshot; doesn't wake the DO.
  return () => {
    const db = new DatabaseSync(filename, { readOnly: true, timeout: 500 })

    try {
      db.exec("BEGIN")

      const all = (sql: string) =>
        db
          .prepare(sql)
          .all()
          .map((row) => ({ ...row }))

      return checked(
        Snapshot,
        {
          jobs: all("SELECT jobId, state FROM jobs ORDER BY jobId"),
          roots: all("SELECT parentJobId,phase FROM flowRoots"),
          edges: all("SELECT childJobId,outcome,CAST(resultPayload AS TEXT) AS result FROM flowMembers"),
          calls: all("SELECT stage,value FROM calls ORDER BY seq"),
          alarms: all("SELECT epoch,firedAt,repairAt,children,parents FROM alarms ORDER BY seq"),
          cuts: all("SELECT epoch,repairAt,jobId FROM crashCut")
        },
        "persisted flow"
      )
    } finally {
      db.close()
    }
  }
}

const awaitSnapshot = async (
  read: () => Snapshot,
  accept: (snapshot: Snapshot) => boolean,
  deadline: number
) => {
  let snapshot = read()

  while (!accept(snapshot) && Date.now() < deadline) {
    await delay(25)
    snapshot = read()
  }

  assert(accept(snapshot), JSON.stringify(snapshot))

  return snapshot
}

if (packed) {
  registerPackedBoundaryTests()

  void test("packed SQLite flow claims children only for its installed parent version", async () => {
    await withJobs(async (fixture) => {
      const { request } = fixture
      await request("POST", "/flow/migrate")
      await request("POST", "/flow/start-v2")
      assert.equal((await request("POST", "/flow/drain-parent-v2", Drained)).value.claimed, 1)
      assert.equal((await request("POST", "/flow/drain-children", Drained)).value.claimed, 0)
      const waiting = await request("GET", "/flow/state", PackedState)
      assert.equal(waiting.roots[0]?.phase, "WaitingChildren")
      assert.equal(waiting.edges[0]?.outcome, null)
      assert.deepEqual(waiting.calls, [{ stage: "fanOut", value: 21 }])
      assert.equal((await request("POST", "/flow/drain-children-v2", Drained)).value.claimed, 1)
      assert.equal((await request("POST", "/flow/drain-parent-v2", Drained)).value.claimed, 1)
      const completed = await request("GET", "/flow/state", PackedState)

      assert.deepEqual(completed.calls, [
        ...waiting.calls,
        { stage: "child-v2", value: 21 },
        { stage: "collect", value: 63 }
      ])

      assert(completed.jobs.every((job) => job.state === "Completed"))
    })
  })

  void test("packed SQLite flow resumes both queues by native alarm after restart without requests", async () => {
    await withJobs(async (fixture) => {
      const { request, restart, stop, resourcePersistencePath } = fixture
      await request("POST", "/flow/migrate")
      const { jobId } = await request("POST", "/flow/start-alarmed", JobId)
      assert.equal(typeof jobId, "string")

      // Observe committed rows directly. No fetch, RPC, alarm delivery override,
      // or call to a drain is made after the one enqueue request.
      const read = await readPackedFlow(resourcePersistencePath)

      const waiting = await awaitSnapshot(
        read,
        (snapshot) => snapshot.alarms.length >= 1,
        Date.now() + deadlineMs
      )

      assert.equal(waiting.alarms.length, 1)
      const [first] = waiting.alarms
      assert(first)
      assert.deepEqual([first.children, first.parents], [0, 1])
      assert.deepEqual(waiting.roots, [{ parentJobId: jobId, phase: "WaitingChildren" }])
      assert.deepEqual(waiting.calls, [{ stage: "fanOut", value: 21 }])
      const [edge] = waiting.edges
      assert(edge)
      assert.deepEqual(waiting.edges, [{ childJobId: edge.childJobId, outcome: null, result: null }])

      assert.deepEqual(
        waiting.jobs.find((job) => job.jobId === edge.childJobId),
        { jobId: edge.childJobId, state: "Pending" }
      )

      await stop()
      assert.deepEqual(read(), waiting, "the first host must stop before any child executes")
      await restart()

      const completed = await awaitSnapshot(
        read,
        (snapshot) => snapshot.alarms.length >= 2,
        first.repairAt + deadlineMs
      )

      const second = completed.alarms[1]
      assert(second)
      assert.notEqual(second.epoch, first.epoch)
      assert(second.repairAt > first.repairAt)
      assert.deepEqual([second.children, second.parents], [1, 1])
      assert.deepEqual(completed.roots, [{ parentJobId: jobId, phase: "Collect" }])

      assert.deepEqual(
        completed.jobs,
        waiting.jobs.map((job) => ({ ...job, state: "Completed" }))
      )

      assert.deepEqual(completed.edges, [
        { childJobId: edge.childJobId, outcome: "Completed", result: '"42"' }
      ])

      assert.deepEqual(completed.calls, [
        { stage: "fanOut", value: 21 },
        { stage: "child", value: 21 },
        { stage: "collect", value: 63 }
      ])
    })
  })

  void test("packed SQLite flow survives SIGKILL after the last child commit before its acknowledgement", async () => {
    await withJobs(
      async (fixture) => {
        const { request, crash, resourcePersistencePath } = fixture
        await request("POST", "/flow/migrate")
        const { jobId } = await request("POST", "/flow/start-alarmed", JobId)
        const read = await readPackedFlow(resourcePersistencePath)

        const before = await awaitSnapshot(
          read,
          (snapshot) => snapshot.cuts.length === 1,
          Date.now() + 2 * deadlineMs
        )

        const [cut] = before.cuts
        const [fanOut] = before.alarms
        assert(cut && fanOut)
        assert.deepEqual(before.roots, [{ parentJobId: jobId, phase: "Collect" }])
        assert.deepEqual(before.edges, [{ childJobId: cut.jobId, outcome: "Completed", result: '"42"' }])

        assert.deepEqual(
          new Map(before.jobs.map((job) => [job.jobId, job.state])),
          new Map([
            [jobId, "Pending"],
            [cut.jobId, "Completed"]
          ])
        )

        assert.deepEqual(before.calls, [
          { stage: "fanOut", value: 21 },
          { stage: "child", value: 21 }
        ])

        assert.equal(before.alarms.length, 1, "the second alarm is still in flight")
        assert.equal(cut.epoch, fanOut.epoch)
        assert(Date.now() < cut.repairAt, "kill while the child acknowledgement is still held")
        await crash()

        const completed = await awaitSnapshot(
          read,
          (snapshot) => snapshot.alarms.length >= 2,
          cut.repairAt + deadlineMs
        )

        const resumed = completed.alarms[1]
        assert(resumed)
        assert.notEqual(resumed.epoch, cut.epoch)
        assert(resumed.firedAt >= cut.repairAt, "the prearmed repair deadline drove recovery")
        assert.deepEqual([resumed.children, resumed.parents], [0, 1])

        assert.deepEqual(
          completed.jobs,
          before.jobs.map((job) => ({ ...job, state: "Completed" }))
        )

        assert.deepEqual(completed.roots, before.roots)
        assert.deepEqual(completed.edges, before.edges)
        assert.deepEqual(completed.cuts, before.cuts)
        assert.deepEqual(completed.calls, [...before.calls, { stage: "collect", value: 63 }])
      },
      { crashGate: true }
    )
  })

  void test("packed SQLite flow commits with its domain receipt and resumes Collect after restart", async () => {
    await withJobs(async (fixture) => {
      const { request, restart } = fixture
      const state = () => request("GET", "/flow/state", PackedState)

      const observed = (result: string) => [
        {
          id: "effect_jobs_operation_total",
          count: 1,
          attributes: {
            "jobs.operation": "enqueue",
            "jobs.phase": "provisional",
            "jobs.outcome": "success",
            "jobs.result": result
          }
        }
      ]

      const empty = await request("GET", "/flow/ready", Schema.Struct({ error: Schema.Unknown }))
      assert.deepEqual(empty.error, { _tag: "SqliteFlowNotReady", reason: "layout" })
      assert.deepEqual(await request("GET", "/flow/ready"), empty)
      await request("POST", "/flow/migrate")
      assert.deepEqual(await request("GET", "/flow/ready"), { value: null })

      assert.deepEqual(await request("POST", "/flow/abort"), {
        error: "rollback-fixture",
        operations: observed("Inserted")
      })

      const rolledBack = await state()
      assert.deepEqual(rolledBack.jobs, [])
      assert.deepEqual(rolledBack.requests, [])
      assert.deepEqual(rolledBack.roots, [])

      const lost = await request(
        "POST",
        "/flow/start",
        Schema.Struct({ error: Schema.Unknown, operations: Schema.Array(Schema.Unknown) })
      )

      assert.deepEqual(lost.error, {
        _tag: "SqliteTransactionUnavailable",
        commitKnowledge: "Unknown"
      })

      assert.deepEqual(lost.operations, observed("Inserted"))
      const inserted = await state()
      const [root] = inserted.jobs
      assert(root)

      const progress = async () => {
        const reply = await request(
          "GET",
          `/flow/progress?id=${root.jobId}`,
          Schema.Struct({ value: Progress })
        )

        assert.ok(reply.value)

        return reply.value
      }

      assert.deepEqual(inserted.requests, [{ id: "report-1", jobId: root.jobId }])

      assert.deepEqual(await request("POST", "/flow/replay"), {
        value: { _tag: "AlreadyPresent", jobId: root.jobId },
        operations: observed("AlreadyPresent")
      })

      assert.deepEqual(await state(), inserted)

      assert.equal((await request("POST", "/flow/drain-parent", Drained)).value.claimed, 1)
      const waiting = await state()
      assert.equal(waiting.roots[0]?.phase, "WaitingChildren")

      assert.equal(
        (
          await request(
            "POST",
            "/flow/ordinary",
            Schema.Struct({ error: Schema.Struct({ reason: Schema.String }) })
          )
        ).error.reason,
        "invalid-artifact"
      )

      assert.deepEqual(await state(), waiting)
      assert.equal((await request("POST", "/flow/drain-children", Drained)).value.claimed, 1)
      const ready = await state()
      assert.equal(ready.roots[0]?.phase, "Collect")
      assert(waiting.edges[0])

      assert.deepEqual(ready.edges, [
        { childJobId: waiting.edges[0].childJobId, outcome: "Completed", result: '"42"' }
      ])

      await restart()
      const reopened = await state()
      assert.notEqual(reopened.epoch, ready.epoch)
      assert.deepEqual(reopened, { ...ready, epoch: reopened.epoch })
      const live = await progress()
      assert.equal(live.phase, "Collect")
      assert.equal(live.state, "Pending")
      assert.equal(live.settled, 1)

      assert.deepEqual(live.children, [
        {
          alias: "part",
          key: "double",
          state: "Completed",
          finalizedAttempts: 1,
          retryAt: null,
          failureCode: null
        }
      ])

      assert.deepEqual(await state(), reopened)
      assert.equal((await request("POST", "/flow/drain-parent", Drained)).value.claimed, 1)
      const completed = await state()

      assert.deepEqual(
        completed.jobs.map((job) => job.state),
        ["Completed", "Completed"]
      )

      assert.deepEqual(completed.calls, [
        { stage: "fanOut", value: 21 },
        { stage: "child", value: 21 },
        { stage: "collect", value: 63 }
      ])

      assert.deepEqual(await request("POST", "/flow/cleanup"), {
        value: { rootsDeleted: 0, membershipsDeleted: 0 }
      })

      assert.deepEqual(await state(), completed)
    })
  })
}

const InvoiceState = Schema.Struct({
  epoch: Schema.String,
  objectId: Schema.String,
  entries: Schema.Array(Schema.Unknown),
  deliveries: Schema.Array(Schema.Unknown),
  scopes: Schema.Unknown,
  drains: Schema.Int,
  jobs: Schema.Array(Row)
})

const Finalization = Schema.Struct({
  finalization: Schema.Unknown,
  before: Schema.Struct({
    state: Schema.String,
    jobId: Schema.String,
    finalizedAttempts: Schema.Int,
    lifecycleVersion: Schema.Int,
    leaseToken: Schema.String
  }),
  ownership: Schema.Struct({ jobId: Schema.String, leaseToken: Schema.String })
})

const FlowState = Schema.Struct({
  epoch: Schema.String,
  domain: Schema.Array(Schema.Unknown),
  jobs: Schema.Array(Row),
  payloads: Schema.Array(Schema.Struct({ jobId: Schema.String, payload: Schema.String })),
  roots: Schema.Array(
    Schema.Struct({
      parentJobId: Schema.String,
      phase: Schema.String,
      publicationId: Schema.String.pipe(Schema.NullOr),
      reconcileUntil: Schema.Int.pipe(Schema.NullOr)
    })
  ),
  members: Schema.Array(
    Schema.Struct({
      parentJobId: Schema.String,
      childJobId: Schema.String,
      alias: Schema.String,
      childKey: Schema.String,
      ordinal: Schema.Int,
      resultRequired: Schema.Int,
      outcome: Schema.String.pipe(Schema.NullOr),
      resultFormat: Schema.Int.pipe(Schema.NullOr),
      resultPayload: Schema.String.pipe(Schema.NullOr),
      resultProjection: Schema.String.pipe(Schema.NullOr)
    })
  ),
  calls: Schema.Array(Schema.Struct({ phase: Schema.String, jobId: Schema.String, detail: Schema.String }))
})

const Tagged = Schema.Struct({ _tag: Schema.String })

const Enqueued = Schema.Struct({
  _tag: Schema.String,
  success: Schema.Struct({ _tag: Schema.String, jobId: Schema.String })
})

const Applied = Schema.Struct({ applied: Tagged })

const Failed = Schema.Struct({
  failure: Schema.Struct({
    _tag: Schema.String,
    reason: Schema.String.pipe(Schema.optionalKey),
    commitKnowledge: Schema.String.pipe(Schema.optionalKey)
  })
})

const Child = Schema.Struct({ childId: Schema.String })

const Retry = {
  childId: Schema.String,
  retryNotBefore: Schema.Int,
  applied: Tagged,
  exact: Tagged,
  different: Tagged
}

const jobById = (rows: readonly Row[], id: string) => {
  const row = rows.find((job) => job.jobId === id)
  assert(row, `Missing job ${id}`)

  return row
}

void test("one explicit source drain delivers and finalizes a DO SQLite job", async (t) => {
  await withJobs(async (fixture) => {
    const { request, restart } = fixture
    const payload = { invoiceId: "fixture-invoice", amountCents: 4200 }
    const operationId = "deliver-fixture-invoice"
    const state = () => request("GET", "/state", InvoiceState)

    const empty = await state()
    assert.deepEqual(empty.jobs, [])
    assert.deepEqual(empty.entries, [])
    assert.deepEqual(empty.deliveries, [])
    assert.deepEqual(empty.scopes, { acquired: 0, released: 0 })
    assert.equal(empty.drains, 0)

    const { _tag, jobId } = await request(
      "POST",
      "/enqueue",
      Schema.Struct({ _tag: Schema.String, jobId: Schema.String }),
      { operationId, payload }
    )

    assert.equal(_tag, "Inserted")
    assert.equal(typeof jobId, "string")
    const pending = await state()
    assert.equal(pending.jobs.length, 1)
    assert(pending.jobs[0])
    const { state: pendingState, finalizedAttempts, finalizationReceipt, jobId: storedId } = pending.jobs[0]

    assert.deepEqual(
      [pendingState, finalizedAttempts, finalizationReceipt, storedId],
      ["Pending", 0, null, jobId]
    )

    assert.deepEqual(pending, { ...empty, jobs: pending.jobs })

    assert.equal(await request("POST", "/assemble"), "assembled")
    const assembled = await state()
    assert.deepEqual(assembled, { ...pending, scopes: { acquired: 1, released: 1 } })

    const drained = await request("POST", "/drain")
    assert.deepEqual(drained, { _tag: "MoreWork", claimed: 1, recovered: 0 })
    const after = await state()
    assert.equal(after.objectId, empty.objectId)
    assert.equal(after.epoch, empty.epoch)
    assert.equal(after.drains, 1)
    assert.deepEqual(after.scopes, { acquired: 2, released: 2 })

    await t.test("observes actual handler entry and its application write", () => {
      assert.deepEqual(
        after.entries,
        [
          {
            payload,
            context: {
              jobId,
              catalog: { queue: "invoices", name: "invoice.deliver", version: 1 },
              producer: { operation: "invoice.issue", operationId, slot: "deliver" },
              nextFinalizationNumber: 1
            }
          }
        ],
        "expected exactly one actual handler entry with the decoded payload"
      )

      assert.deepEqual(after.deliveries, [
        {
          jobId,
          ...payload,
          confirmation: "delivered:fixture-invoice:4200"
        }
      ])
    })

    await t.test("reads independent durable finalization evidence", () => {
      assert.equal(after.jobs.length, 1)
      const [job] = after.jobs
      assert(job)
      assert.equal(job.jobId, jobId)
      assert.equal(job.state, "Completed", "expected persisted Completed state")
      assert.equal(job.finalizedAttempts, 1)
      assert.equal(job.stalledCount, 0)
      assert.equal(job.lifecycleVersion, 2)
      assert.equal(job.leaseToken, null)
      assert.equal(job.leaseExpiresAt, null)

      assert.ok(
        job.completedAt !== null && Number.isInteger(job.completedAt) && job.completedAt >= job.createdAt
      )

      assert(job.finalizationReceipt)
      const receipt = checked(Finalization, JSON.parse(job.finalizationReceipt), "finalization receipt")
      assert.deepEqual(receipt.finalization, { _tag: "Complete" })
      assert.equal(receipt.before.state, "Active")
      assert.equal(receipt.before.jobId, jobId)
      assert.equal(receipt.before.finalizedAttempts, 0)
      assert.equal(receipt.before.lifecycleVersion, 1)
      assert.equal(receipt.ownership.jobId, jobId)
      assert.equal(receipt.ownership.leaseToken, receipt.before.leaseToken)
      assert.ok(receipt.ownership.leaseToken)
    })

    await restart()
    const reopened = await state()
    assert.notEqual(reopened.epoch, after.epoch)

    assert.deepEqual(reopened, {
      ...after,
      epoch: reopened.epoch,
      entries: [],
      drains: 0,
      scopes: { acquired: 0, released: 0 }
    })

    t.diagnostic(
      JSON.stringify({
        objectId: after.objectId,
        beforeRestart: after.epoch,
        afterRestart: reopened.epoch,
        handlerEntries: [
          pending.entries.length,
          assembled.entries.length,
          after.entries.length,
          reopened.entries.length
        ],
        deliveries: [
          pending.deliveries.length,
          assembled.deliveries.length,
          after.deliveries.length,
          reopened.deliveries.length
        ],
        finalizedAttempts: [
          pending.jobs[0].finalizedAttempts,
          jobById(assembled.jobs, jobId).finalizedAttempts,
          jobById(after.jobs, jobId).finalizedAttempts,
          jobById(reopened.jobs, jobId).finalizedAttempts
        ],
        drains: [pending.drains, assembled.drains, after.drains, reopened.drains]
      })
    )
  })
})

void test("same-object flow publication rolls back a partial plan and reconciles the exact committed command", async () => {
  await withJobs(async (fixture) => {
    const { request, restart } = fixture
    const state = () => request("GET", "/flow/state", FlowState)
    const empty = await state()

    const abort = await request(
      "POST",
      "/flow/abort",
      Schema.Struct({ _tag: Schema.String, failure: Schema.String })
    )

    assert.equal(abort._tag, "Failure")
    assert.equal(abort.failure, "abort-domain")
    assert.deepEqual(await state(), empty)

    const enqueued = await request("POST", "/flow/enqueue", Enqueued)
    assert.equal(enqueued._tag, "Success")
    assert.equal(enqueued.success._tag, "Inserted")
    const { jobId } = enqueued.success
    const pending = await state()
    assert.deepEqual(pending.domain, [{ request: "commit" }])

    assert.deepEqual(pending.roots, [
      {
        parentJobId: jobId,
        joinPolicy: "allSettled",
        phase: "FanOut",
        publicationId: null,
        reconcileUntil: null
      }
    ])

    assert.equal(pending.jobs[0]?.state, "Pending")
    assert.equal(pending.payloads.length, 1)
    const replay = await request("POST", "/flow/enqueue", Enqueued)
    assert.equal(replay._tag, "Success")
    assert.deepEqual(replay.success, { _tag: "AlreadyPresent", jobId })
    assert.deepEqual(await state(), pending)

    const conflict = await request(
      "POST",
      "/flow/conflict",
      Schema.Struct({ _tag: Schema.String, failure: Tagged })
    )

    assert.equal(conflict._tag, "Failure")
    assert.equal(conflict.failure._tag, "JobIntegrityConflict")
    assert.deepEqual(await state(), pending)

    const result = await request(
      "POST",
      "/flow/publish",
      Schema.Struct({
        rolledBack: Tagged,
        stillOwned: Tagged,
        afterRollback: FlowState,
        lostAck: Tagged,
        applied: Tagged,
        unrelated: Tagged,
        staleWrite: Failed
      })
    )

    assert.equal(result.rolledBack._tag, "Unknown")
    assert.equal(result.stillOwned._tag, "StillOwned")
    assert.equal(result.afterRollback.jobs.length, 1)
    assert.equal(result.afterRollback.jobs[0]?.state, "Active")
    assert.deepEqual(result.afterRollback.payloads, pending.payloads)
    assert.deepEqual(result.afterRollback.roots, pending.roots)
    assert.deepEqual(result.afterRollback.members, [])
    assert.equal(result.lostAck._tag, "Unknown")
    assert.equal(result.applied._tag, "Applied")
    assert.equal(result.unrelated._tag, "OwnershipLost")
    assert.equal(result.staleWrite.failure._tag, "JobOwnershipLost")

    const published = await state()
    assert.equal(published.jobs.length, 3)
    assert.deepEqual(published.domain, pending.domain)
    assert.equal(published.roots[0]?.phase, "WaitingChildren")
    assert.ok(published.roots[0].publicationId)
    const parent = jobById(published.jobs, jobId)
    assert.equal(published.roots[0].reconcileUntil, parent.updatedAt + 750)

    assert.deepEqual(
      [
        parent.state,
        parent.leaseToken,
        parent.leaseExpiresAt,
        parent.finalizedAttempts,
        parent.lifecycleVersion
      ],
      ["WaitingChildren", null, null, 0, 2]
    )

    assert.deepEqual(
      published.members.map((member) => [
        member.parentJobId,
        member.alias,
        member.childKey,
        member.ordinal,
        member.resultRequired
      ]),
      [
        [jobId, "render", "a", 0, 1],
        [jobId, "render", "b", 1, 1]
      ]
    )

    for (const [index, member] of published.members.entries()) {
      const child = jobById(published.jobs, member.childJobId)
      const artifact = published.payloads.find((payload) => payload.jobId === member.childJobId)
      assert(artifact)

      assert.deepEqual(
        [child.state, child.queue, child.operationId, child.createdAt],
        ["Pending", "flow-children", jobId, parent.updatedAt]
      )

      assert.equal(JSON.parse(artifact.payload), index === 0 ? "first" : "second")
    }

    assert.equal(published.payloads.length, 3)

    await restart()
    const reopened = await state()
    assert.notEqual(reopened.epoch, published.epoch)
    assert.deepEqual(reopened, { ...published, epoch: reopened.epoch })
  })
})

void test("an empty SQLite flow plan makes Collect runnable without spending an attempt", async () => {
  await withJobs(async (fixture) => {
    const { request } = fixture
    await request("POST", "/flow/enqueue")
    assert.equal((await request("POST", "/flow/empty", Applied)).applied._tag, "Applied")
    const stored = await request("GET", "/flow/state", FlowState)
    assert.equal(stored.roots[0]?.phase, "Collect")
    assert.deepEqual(stored.members, [])
    assert.equal(stored.jobs.length, 1)
    const [parent] = stored.jobs
    assert(parent)

    assert.deepEqual(
      [parent.state, parent.leaseToken, parent.finalizedAttempts, parent.lifecycleVersion],
      ["Pending", null, 0, 2]
    )
  })
})

void test("the last SQLite child commits its exact result, outcome and Collect eligibility together", async () => {
  await withJobs(async (fixture) => {
    const { request, restart } = fixture
    const state = () => request("GET", "/flow/state", FlowState)
    const root = (await request("POST", "/flow/enqueue", Enqueued)).success.jobId
    await request("POST", "/flow/publish")
    const first = await request("POST", "/flow/complete", Schema.Struct({ missing: Failed, applied: Tagged }))
    assert.equal(first.missing.failure.reason, "invalid-input")
    assert.equal(first.applied._tag, "Applied")
    const waiting = await state()
    const parent = jobById(waiting.jobs, root)
    assert.equal(parent.state, "WaitingChildren")
    assert.equal(parent.leaseExpiresAt, null)
    assert.equal(waiting.roots[0]?.phase, "WaitingChildren")
    assert(waiting.roots[0].reconcileUntil !== null)
    assert.equal(waiting.members.filter((member) => member.outcome === "Completed").length, 1)

    const last = await request(
      "POST",
      "/flow/last-with-loss",
      Schema.Struct({
        childId: Schema.String,
        rolledBack: Tagged,
        retryable: Tagged,
        afterRollback: FlowState,
        differentValue: Tagged,
        differentProjection: Tagged,
        noResult: Tagged,
        lostAck: Tagged,
        exact: Tagged
      })
    )

    assert.equal(last.rolledBack._tag, "Unknown")
    assert.equal(last.retryable._tag, "StillOwned")
    assert.deepEqual(last.afterRollback.roots, waiting.roots)
    assert.deepEqual(last.afterRollback.members, waiting.members)

    assert.deepEqual(
      last.afterRollback.jobs.find((job) => job.jobId === root),
      parent
    )

    const active = jobById(last.afterRollback.jobs, last.childId)

    assert.deepEqual(
      [active.state, active.finalizedAttempts, active.finalizationReceipt],
      ["Active", 0, null]
    )

    for (const outcome of [last.differentValue, last.differentProjection, last.noResult]) {
      assert.equal(outcome._tag, "OwnershipLost")
    }

    assert.equal(last.lostAck._tag, "Unknown")
    assert.equal(last.exact._tag, "Applied")

    const committed = await state()
    const runnable = jobById(committed.jobs, root)
    const finishedChild = jobById(committed.jobs, last.childId)

    assert.deepEqual(
      [
        runnable.state,
        runnable.availableAt,
        runnable.finalizedAttempts,
        runnable.lifecycleVersion,
        runnable.leaseToken
      ],
      ["Pending", finishedChild.updatedAt, 0, 3, null]
    )

    assert.deepEqual(committed.roots, [
      {
        ...waiting.roots[0],
        phase: "Collect",
        reconcileUntil: Math.max(waiting.roots[0].reconcileUntil, finishedChild.updatedAt + 750)
      }
    ])

    assert.deepEqual(
      committed.members.map((member) => {
        assert(member.resultPayload && member.resultProjection)

        return [
          member.outcome,
          member.resultFormat,
          JSON.parse(member.resultPayload),
          JSON.parse(member.resultProjection)
        ]
      }),
      [
        ["Completed", 1, "11", { data: "11", protected: {} }],
        ["Completed", 1, "22", { data: "22", protected: {} }]
      ]
    )

    assert.equal(committed.jobs.filter((job) => job.state === "Completed").length, 2)
    await restart()
    const reopened = await state()
    assert.notEqual(reopened.epoch, committed.epoch)
    assert.deepEqual(reopened, { ...committed, epoch: reopened.epoch })
  })
})

for (const scenario of [
  {
    enqueue: "enqueue",
    failure: "expire",
    join: "allSettled",
    phase: "Collect",
    state: "Pending",
    attempt: 0
  },
  {
    enqueue: "strict",
    failure: "dead",
    join: "allSucceeded",
    phase: "JoinFailed",
    state: "Dead",
    attempt: 1
  }
]) {
  void test(`SQLite ${scenario.join} resolves only after the remaining child settles`, async () => {
    await withJobs(async (fixture) => {
      const { request } = fixture
      const root = (await request("POST", `/flow/${scenario.enqueue}`, Enqueued)).success.jobId
      await request("POST", "/flow/publish")
      const failed = await request("POST", `/flow/${scenario.failure}`, Child)
      const waiting = await request("GET", "/flow/state", FlowState)
      assert.equal(waiting.roots[0]?.phase, "WaitingChildren")
      const terminal = jobById(waiting.jobs, failed.childId)
      assert.deepEqual([terminal.state, terminal.finalizedAttempts], ["Dead", scenario.attempt])
      const edge = waiting.members.find((member) => member.childJobId === failed.childId)
      assert(edge)

      assert.deepEqual(
        [edge.outcome, edge.resultFormat, edge.resultPayload, edge.resultProjection],
        ["Dead", null, null, null]
      )

      assert.equal((await request("POST", "/flow/complete", Applied)).applied._tag, "Applied")
      const joined = await request("GET", "/flow/state", FlowState)
      const parent = jobById(joined.jobs, root)
      assert.equal(joined.roots[0]?.phase, scenario.phase)

      assert.deepEqual(
        [parent.state, parent.finalizedAttempts, parent.lastFailureCode],
        [scenario.state, 0, scenario.state === "Dead" ? "flow_child_failed" : null]
      )

      assert.deepEqual(
        joined.members.map((member) => member.outcome).sort((a, b) => String(a).localeCompare(String(b))),
        ["Completed", "Dead"]
      )

      const read = () => request("GET", `/flow/progress?id=${root}&join=${scenario.join}`)

      const valid = checked(
        Schema.Struct({ _tag: Schema.String, success: Progress }),
        await read(),
        "flow progress"
      )

      assert.equal(valid._tag, "Success")
      assert.equal(valid.success.phase, scenario.phase)
      assert.equal(valid.success.settled, 2)
      await request("POST", `/flow/flip-sealed-phase?id=${root}`)

      assert.deepEqual(await read(), {
        _tag: "Failure",
        failure: { _tag: "FlowProgressReadError", reason: "invalid-artifact" }
      })
    })
  })
}

void test("SQLite retains a child's retry lower bound and unsealed edge across restart", async () => {
  await withJobs(async (fixture) => {
    const { request, restart } = fixture
    const root = (await request("POST", "/flow/enqueue", Enqueued)).success.jobId

    const progress = async (id = root) => {
      const result = await request(
        "GET",
        `/flow/progress?id=${encodeURIComponent(id)}`,
        Schema.Struct({ _tag: Schema.String, success: Progress.pipe(Schema.NullOr) })
      )

      assert.equal(result._tag, "Success")

      return result.success
    }

    assert.equal(await progress("absent-root"), null)
    assert.equal(await progress("\0"), null)
    assert.equal(await progress(`${root}\0extra`), null)
    assert.deepEqual((await progress())?.children, [])
    await request("POST", "/flow/publish")
    const retried = await request("POST", "/flow/retry", Schema.Struct(Retry))
    assert.equal(retried.applied._tag, "Unknown")
    assert.equal(retried.exact._tag, "Applied")
    assert.equal(retried.different._tag, "OwnershipLost")
    const waiting = await request("GET", "/flow/state", FlowState)
    assert.equal(waiting.roots[0]?.phase, "WaitingChildren")
    const child = jobById(waiting.jobs, retried.childId)
    assert.equal(child.state, "RetryScheduled")
    assert.equal(child.availableAt, retried.retryNotBefore)
    assert.equal(child.leaseToken, null)

    assert.deepEqual(
      waiting.members.map((member) => member.outcome),
      [null, null]
    )

    const waitingProgress = await progress()
    assert(waitingProgress)
    const edge = waiting.members.find((member) => member.childJobId === child.jobId)
    assert(edge)
    assert.equal(waitingProgress.phase, "WaitingChildren")
    assert.equal(waitingProgress.settled, 0)

    assert.deepEqual(
      waitingProgress.children.find((entry) => entry.state === "RetryScheduled"),
      {
        alias: "render",
        key: edge.childKey,
        state: "RetryScheduled",
        finalizedAttempts: 1,
        retryAt: retried.retryNotBefore,
        failureCode: "fixture_retry"
      }
    )

    assert.equal(await progress(child.jobId), null)
    assert.deepEqual(await request("GET", "/flow/state"), waiting)
    await restart()
    assert.equal((await request("POST", "/flow/drain-children", Drain)).claimed, 1)
    const resumed = await request("GET", "/flow/state", FlowState)
    assert.notEqual(resumed.epoch, waiting.epoch)

    assert.deepEqual(
      resumed.jobs.find((job) => job.jobId === child.jobId),
      child
    )

    assert.equal(resumed.members.find((member) => member.childJobId === child.jobId)?.outcome, null)
    assert.equal(resumed.roots[0]?.phase, "WaitingChildren")
    assert.equal((await progress())?.settled, 1)
  })
})

void test("SQLite rejects a different retry lower bound even when it produces the same row", async () => {
  await withJobs(async (entry) => {
    await entry.request("POST", "/flow/enqueue")
    await entry.request("POST", "/flow/publish")

    const retried = await entry.request(
      "POST",
      "/flow/retry-policy-wins",
      Schema.Struct({
        ...Retry,
        observed: Schema.Struct({ state: Schema.String, availableAt: Schema.Int }),
        originalPlan: Schema.Unknown,
        alternativePlan: Schema.Unknown
      })
    )

    assert.equal(retried.applied._tag, "Unknown")
    assert.equal(retried.observed.state, "RetryScheduled")
    assert.ok(retried.observed.availableAt > retried.retryNotBefore + 1)
    assert.deepEqual(retried.originalPlan, retried.observed)
    assert.deepEqual(retried.alternativePlan, retried.observed)
    assert.equal(retried.exact._tag, "Applied")
    assert.equal(retried.different._tag, "OwnershipLost")
  })
})

void test("terminal lease recovery can seal the last SQLite edge", async () => {
  await withJobs(async (fixture) => {
    const { request } = fixture
    await request("POST", "/flow/enqueue")
    await request("POST", "/flow/publish")
    assert.equal((await request("POST", "/flow/complete", Applied)).applied._tag, "Applied")

    const last = await request(
      "POST",
      "/flow/expire",
      Schema.Struct({ childId: Schema.String, early: Schema.Int, recovered: Schema.Int })
    )

    assert.equal(last.early, 0)
    assert.equal(last.recovered, 1)
    const joined = await request("GET", "/flow/state", FlowState)
    assert.equal(joined.roots[0]?.phase, "Collect")
    assert.equal(jobById(joined.jobs, joined.roots[0].parentJobId).state, "Pending")
    assert.equal(joined.members.find((member) => member.childJobId === last.childId)?.outcome, "Dead")
  })
})

void test("the SQLite flow worker reopens directly into Collect and reads both typed pages", async () => {
  await withJobs(async (fixture) => {
    const { request, restart } = fixture
    const state = () => request("GET", "/flow/state", FlowState)
    const root = (await request("POST", "/flow/enqueue", Enqueued)).success.jobId
    assert.equal((await request("POST", "/flow/drain-parent", Drain)).claimed, 1)
    const waiting = await state()
    assert.equal(waiting.roots[0]?.phase, "WaitingChildren")
    assert.deepEqual(waiting.calls, [{ phase: "fanOut", jobId: root, detail: '"parent"' }])
    assert.equal((await request("POST", "/flow/drain-parent", Drain)).claimed, 0)
    assert.deepEqual(await state(), waiting)
    assert.equal((await request("POST", "/flow/drain-children", Drain)).claimed, 2)
    const ready = await state()
    assert.equal(ready.roots[0]?.phase, "Collect")
    assert.equal(jobById(ready.jobs, root).state, "Pending")
    assert.equal(ready.calls.length, 3)
    assert(waiting.members[0] && waiting.members[1])

    assert.deepEqual(
      new Map(ready.calls.slice(1).map((call) => [call.jobId, [call.phase, JSON.parse(call.detail)]])),
      new Map([
        [waiting.members[0].childJobId, ["render", "first"]],
        [waiting.members[1].childJobId, ["render", "second"]]
      ])
    )

    await restart()
    const reopened = await state()
    assert.notEqual(reopened.epoch, ready.epoch)
    assert.deepEqual(reopened, { ...ready, epoch: reopened.epoch })
    assert.equal((await request("POST", "/flow/drain-parent", Drain)).claimed, 1)
    const completed = await state()
    const parent = jobById(completed.jobs, root)
    assert.deepEqual([parent.state, parent.finalizedAttempts, parent.leaseToken], ["Completed", 1, null])
    assert.deepEqual(completed.roots, ready.roots)
    assert.deepEqual(completed.members, ready.members)
    assert.deepEqual(completed.calls.slice(0, 3), ready.calls)
    assert.equal(completed.calls.length, 4)
    const call = completed.calls[3]
    assert(call)
    assert.deepEqual([call.phase, call.jobId], ["collect", root])

    assert.deepEqual(JSON.parse(call.detail), {
      exhausted: true,
      pages: waiting.members.map((member, index) => [
        {
          _tag: "Completed",
          key: member.childKey,
          childJobId: member.childJobId,
          result: index === 0 ? 11 : 22
        }
      ])
    })

    assert.equal((await request("POST", "/flow/drain-parent", Drain)).claimed, 0)
    assert.equal((await request("POST", "/flow/drain-children", Drain)).claimed, 0)
    assert.deepEqual(await state(), completed)
  })
})

void test("SQLite Collect reads a failure and a typed success under allSettled", async () => {
  await withJobs(async (fixture) => {
    const { request } = fixture
    const root = (await request("POST", "/flow/enqueue", Enqueued)).success.jobId
    await request("POST", "/flow/drain-parent")
    const failed = await request("POST", "/flow/dead", Child)
    assert.equal((await request("POST", "/flow/drain-children", Drain)).claimed, 1)
    assert.equal((await request("POST", "/flow/drain-parent", Drain)).claimed, 1)
    const completed = await request("GET", "/flow/state", FlowState)
    assert.equal(jobById(completed.jobs, root).state, "Completed")
    const call = completed.calls.at(-1)
    assert(call)
    assert.deepEqual([call.phase, call.jobId], ["collect", root])

    assert.deepEqual(JSON.parse(call.detail), {
      exhausted: true,
      pages: completed.members.map((member, index) => {
        const identity = { childJobId: member.childJobId, key: member.childKey }

        return [
          member.childJobId === failed.childId
            ? {
                ...identity,
                _tag: "Failed",
                state: "Dead",
                failureCode: "fixture_rejected"
              }
            : { ...identity, _tag: "Completed", result: index === 0 ? 11 : 22 }
        ]
      })
    })
  })
})

void test("SQLite flow readiness rejects missing and incompatible DDL without writes", async () => {
  await withJobs(async (fixture) => {
    const { request, restart } = fixture
    const ready = () => request("GET", "/flow/ready")
    const state = () => request("GET", "/flow/state", FlowState)
    assert.deepEqual(await ready(), { _tag: "Success", success: null })

    for (const guard of ["foreign-keys", "checks"]) {
      const result = await request("POST", `/flow/disabled-constraint?guard=${guard}`, Failed)
      assert.equal(result.failure._tag, "SqliteFlowNotReady")
      assert.equal(result.failure.reason, "constraints")
      await restart()
      assert.deepEqual(await ready(), { _tag: "Success", success: null })
    }

    await request("POST", "/flow/enqueue")
    const before = await state()
    await request("POST", "/flow/drop-cleanup-index")
    const missing = checked(Failed, await ready(), "missing index")
    assert.equal(missing.failure._tag, "SqliteFlowNotReady")
    assert.equal(missing.failure.reason, "layout")
    assert.deepEqual(await ready(), missing)
    await request("POST", "/flow/wrong-cleanup-index")
    assert.deepEqual(await ready(), missing)
    assert.deepEqual(await request("POST", "/flow/try-drain"), missing)
    assert.deepEqual(await request("POST", "/flow/cleanup?roots=1&memberships=2"), missing)
    assert.deepEqual(await state(), before)
    await restart()
    assert.deepEqual(await ready(), missing)
  })
})

for (const kind of ["publication", "settlement"]) {
  void test(`SQLite cleanup keeps ${kind} evidence after a lost acknowledgement`, async () => {
    await withJobs(async (fixture) => {
      const { request } = fixture
      await request("POST", "/flow/enqueue")

      if (kind === "settlement") {
        await request("POST", "/flow/publish")
        await request("POST", "/flow/complete")
      }

      assert.deepEqual(await request("POST", `/flow/${kind}-window`), {
        applied: { _tag: "Unknown" },
        cleanup: {
          finalized: { _tag: "Applied" },
          protectedCleanup: { rootsDeleted: 0, membershipsDeleted: 0 },
          exact: { _tag: "Applied" },
          expiredCleanup: {
            rootsDeleted: 1,
            membershipsDeleted: kind === "publication" ? 0 : 2
          }
        }
      })
    })
  })
}

const cleanupResult = (value: unknown) =>
  checked(Schema.Struct({ success: Schema.Unknown }), value, "cleanup").success

const cleanupFailure = (value: unknown) => checked(Failed, value, "cleanup").failure

void test("SQLite cleanup respects a domain hold, releases children, and keeps their own retention", async () => {
  await withJobs(async (fixture) => {
    const { request, restart } = fixture
    const state = () => request("GET", "/flow/state", FlowState)

    const cleanup = (memberships: number) =>
      request("POST", `/flow/cleanup?roots=1&memberships=${memberships}`)

    const detached = () => request("POST", "/flow/cleanup-children?limit=1")
    const root = (await request("POST", "/flow/enqueue", Enqueued)).success.jobId
    await request("POST", "/flow/drain-parent")

    assert.deepEqual(cleanupResult(await cleanup(2)), {
      rootsDeleted: 0,
      membershipsDeleted: 0
    })

    await request("POST", "/flow/drain-children")
    await request("POST", "/flow/drain-parent")
    const complete = await state()
    const [old, recent] = complete.members.map((edge) => edge.childJobId)
    assert(old && recent)

    assert.deepEqual(cleanupResult(await cleanup(2)), {
      rootsDeleted: 0,
      membershipsDeleted: 0
    })

    for (const id of [root, old]) {
      assert.equal(await request("POST", `/flow/age?jobId=${id}&expireProof=true`), 1)
    }

    const pinned = await state()

    assert.deepEqual(cleanupResult(await cleanup(1)), {
      rootsDeleted: 0,
      membershipsDeleted: 0
    })

    assert.equal(cleanupResult(await detached()), 0)
    assert.deepEqual(await state(), pinned)

    await request("POST", `/flow/hold?jobId=${root}`)
    const held = await state()
    const blocked = cleanupFailure(await cleanup(2))
    assert.equal(blocked._tag, "SqliteStoreUnavailable")
    assert.equal(blocked.commitKnowledge, "Unknown")
    assert.deepEqual(await state(), held)
    await request("POST", `/flow/unhold?jobId=${root}`)

    assert.deepEqual(cleanupResult(await cleanup(2)), {
      rootsDeleted: 1,
      membershipsDeleted: 2
    })

    const released = await state()
    assert.deepEqual(released.roots, [])
    assert.deepEqual(released.members, [])
    assert.equal(released.jobs.length, 2)
    assert.equal(released.payloads.length, 2)

    await request("POST", `/flow/hold?jobId=${old}`)
    const heldChild = await state()
    assert.equal(cleanupFailure(await detached())._tag, "SqliteStoreUnavailable")
    assert.deepEqual(await state(), heldChild)
    await request("POST", `/flow/unhold?jobId=${old}`)
    assert.equal(cleanupResult(await detached()), 1)
    assert.equal(cleanupResult(await detached()), 0)
    const kept = await state()

    assert.deepEqual(
      kept.jobs.map((job) => job.jobId),
      [recent]
    )

    assert.deepEqual(
      kept.payloads.map((payload) => payload.jobId),
      [recent]
    )

    await restart()
    const reopened = await state()
    assert.notEqual(reopened.epoch, kept.epoch)
    assert.deepEqual(reopened, { ...kept, epoch: reopened.epoch })
  })
})

void test("SQLite flow cleanup enforces both batch limits and rolls back earlier deletes in a held batch", async () => {
  await withJobs(async (fixture) => {
    const { request } = fixture
    const state = () => request("GET", "/flow/state", FlowState)

    const cleanup = (roots: number, memberships: number) =>
      request("POST", `/flow/cleanup?roots=${roots}&memberships=${memberships}`)

    for (const path of ["enqueue", "enqueue-second"]) {
      const { jobId } = (await request("POST", `/flow/${path}`, Enqueued)).success
      await request("POST", "/flow/drain-parent")
      await request("POST", "/flow/drain-children")
      await request("POST", "/flow/drain-parent")
      assert.equal(await request("POST", `/flow/age?jobId=${jobId}&expireProof=true`), 1)
    }

    const before = await state()
    const last = before.roots.map((root) => root.parentJobId).sort((a, b) => a.localeCompare(b))[1]
    assert(last)
    assert.equal(cleanupFailure(await cleanup(0, 4)).reason, "invalid-input")
    assert.equal(cleanupFailure(await cleanup(2, 2049)).reason, "invalid-input")
    await request("POST", `/flow/hold?jobId=${last}`)
    const held = await state()
    assert.equal(cleanupFailure(await cleanup(2, 4))._tag, "SqliteStoreUnavailable")
    assert.deepEqual(await state(), held)
    await request("POST", `/flow/unhold?jobId=${last}`)

    assert.deepEqual(cleanupResult(await cleanup(1, 4)), {
      rootsDeleted: 1,
      membershipsDeleted: 2
    })

    assert.deepEqual(
      (await state()).roots.map((root) => root.parentJobId),
      [last]
    )

    // Refill the earlier root's identity; the global membership budget still
    // allows only one two-child plan in a two-root batch.
    const old = before.roots.find((root) => root.parentJobId !== last)?.parentJobId
    assert(old)
    const operationId = jobById(before.jobs, old).operationId
    const path = operationId === "same-operation" ? "enqueue" : "enqueue-second"
    const replacement = (await request("POST", `/flow/${path}`, Enqueued)).success.jobId
    await request("POST", "/flow/drain-parent")
    await request("POST", "/flow/drain-children")
    await request("POST", "/flow/drain-parent")
    assert.equal(await request("POST", `/flow/age?jobId=${replacement}&expireProof=true`), 1)

    assert.deepEqual(cleanupResult(await cleanup(2, 3)), {
      rootsDeleted: 1,
      membershipsDeleted: 2
    })

    assert.equal((await state()).roots.length, 1)
  })
})
