import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { performance } from "node:perf_hooks"
import { test } from "node:test"
import * as Schema from "effect/Schema"
import * as Native from "./Native.ts"

const packedConsumer = process.env.JOBS_DO_SQLITE_PACKED_CONSUMER
const deadlineMs = 3000
const withDeadline = Native.deadline(deadlineMs)
const { script, inputs } = await Native.bundleWorker(import.meta.dirname, deadlineMs, packedConsumer)

assert.ok(
  inputs.every(
    (path) => !path.includes("node_modules/alchemy/") && !path.includes("node_modules/@alchemy.run/")
  )
)

if (packedConsumer !== undefined) {
  assert.ok(inputs.includes("node_modules/effect-jobs/dist/internal/do-sqlite/Transaction.js"))
  assert.ok(inputs.includes("node_modules/effect-jobs/dist/internal/do-sqlite/Storage.js"))

  assert.ok(
    inputs.every(
      (path) =>
        path === "Worker.mts" ||
        path === "Clock.mts" ||
        path.startsWith("node_modules/effect-jobs/dist/") ||
        path.startsWith("node_modules/effect/")
    )
  )
}

type State = typeof State.Type

const State = Schema.Struct({
  epoch: Schema.NonEmptyString,
  events: Schema.Array(Schema.String),
  domain: Schema.Array(Schema.Unknown),
  jobs: Schema.Array(Schema.Unknown),
  payloads: Schema.Array(Schema.Unknown),
  receipts: Schema.Array(Schema.Unknown)
})

type Receipt = typeof Receipt.Type

const Receipt = Schema.Struct({
  operationId: Schema.String,
  result: Schema.Struct({ _tag: Schema.String, jobId: Schema.String })
})

const Success = Schema.Struct({ outcome: Schema.Literal("Success"), receipt: Receipt })
const parse = (text: string): unknown => JSON.parse(text)
interface Store {
  state(query?: string): Promise<State>
  mutate(mode: string, status?: number, operation?: string): Promise<unknown>
  loseResponse(query?: string): Promise<{ body: string; headers: { get(name: string): string | null } }>
  observations: readonly unknown[]
  barrierEntered: Promise<void>
  releaseBarrier(): void
  receipt(query: string, status?: number): Promise<string>
  restart(): Promise<void>
}

const withStore = async (run: (fixture: Store) => Promise<void>) => {
  const observations: unknown[] = []
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()

  const observer: Native.Observer = async (request) => {
    const phase = new URL(request.url).pathname.slice(1)
    const details = await request.json()
    assert(Schema.is(Schema.Record(Schema.String, Schema.Unknown))(details))
    observations.push({ ...details, phase })

    if (phase === "sync-entered") {
      entered.resolve()
      await release.promise
    }

    return new Response(null, { status: 204 })
  }

  await Native.withStore({ name: "qualification-do-sqlite", script, deadlineMs, observer }, async (store) => {
    const { call, restart } = store

    await run({
      state: async (query = "") => {
        const state = parse((await call("/state" + query)).body)
        assert(Schema.is(State)(state))

        return state
      },
      mutate: async (mode, status = 200, operation = "issue-42") =>
        parse((await call(`/${mode}?operation=${operation}`, { status, method: "POST" })).body),
      loseResponse: (query = "") => call("/lose-response" + query, { status: 503, method: "POST" }),
      observations,
      barrierEntered: entered.promise,
      releaseBarrier: () => {
        observations.push({ phase: "sync-released" })
        release.resolve()
      },
      receipt: async (query, status = 200) => (await call("/receipt?" + query, { status })).body,
      restart
    })
  })
}

const failure = (
  channel: "Fail" | "Die" | "Interrupt",
  details: { tag?: string; expected?: boolean; reason?: string } = {}
) => ({
  outcome: "Failure",
  reasons: [{ channel, ...details }]
})

const escaped = {
  enqueue: failure("Fail", { tag: "JobsTransactionClosed" }),
  domain: failure("Fail", { tag: "SqliteTransactionClosed" })
}

const allWrites = ["domain-written", "job-written", "payload-written", "receipt-written"]
const begin = ["native-start", "native-callback", "effect-callback", "domain-written", "codec-entered"]
const codec = ["codec-suspended", "codec-resumed", "codec-exited"]
const closed = ["owner-closed", "native-rejected"]
const committed = ["owner-closed", "native-fulfilled", "sync-start", "sync-complete"]
const bodyWritten = [...begin, ...codec, ...allWrites.slice(1)]

const assertEmpty = (state: State) => {
  assert.deepEqual(state.domain, [])
  assert.deepEqual(state.jobs, [])
  assert.deepEqual(state.payloads, [])
  assert.deepEqual(state.receipts, [])
}

const encodeHex = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("hex").toUpperCase()

const assertCommitted = (state: State, receipt: Receipt) => {
  assert.equal(receipt.operationId, "issue-42")
  assert.equal(receipt.result._tag, "Inserted")
  const id = receipt.result.jobId
  assert.match(id, /^[0-9a-f-]{36}$/)
  assert.deepEqual(state.domain, [{ operation_id: "issue-42", value: "issued" }], "domain commit")

  assert.deepEqual(state.jobs, [
    {
      id,
      operation: "invoice.issue",
      operation_id: "issue-42",
      slot: "generate",
      queue: "qualification",
      name: "invoice.generate",
      version: 1
    }
  ])

  assert.deepEqual(state.payloads, [
    {
      job_id: id,
      format: 1,
      bytes: encodeHex("wire:invoice-42"),
      projection: encodeHex({ data: "wire:invoice-42", protected: {} })
    }
  ])

  assert.deepEqual(state.receipts, [
    {
      operation_id: "issue-42",
      job_id: id,
      body: JSON.stringify(receipt)
    }
  ])
}

void test("commit uses a real suspended Context codec and closes both write capabilities", () =>
  withStore(async (fixture) => {
    const result = await fixture.mutate("commit")
    assert(Schema.is(Success)(result))
    assert.deepEqual(result, { outcome: "Success", escaped, receipt: result.receipt })
    const rows = await fixture.state()
    assert.deepEqual(rows.events, [...bodyWritten, ...committed])
    assertCommitted(rows, result.receipt)
    assert.equal(await fixture.receipt("operation=issue-42"), JSON.stringify(result.receipt))
    assertEmpty(await fixture.state("?object=separate-store"))
  }))

void test("an equal enqueue compares the stored bytes and preserves all four rows", () =>
  withStore(async (fixture) => {
    const result = await fixture.mutate("commit")
    assert(Schema.is(Success)(result))
    const duplicate = await fixture.mutate("duplicate")

    assert.deepEqual(duplicate, {
      outcome: "Success",
      escaped,
      receipt: {
        operationId: "issue-42",
        result: {
          _tag: "AlreadyPresent",
          jobId: result.receipt.result.jobId
        }
      }
    })

    assertCommitted(await fixture.state(), result.receipt)
  }))

void test("propagated admission failure rolls back preceding domain, job, payload and receipt", () =>
  withStore(async (fixture) => {
    assert.deepEqual(await fixture.mutate("incompatible"), {
      ...failure("Fail", { tag: "JobPolicyIncompatible" }),
      escaped
    })

    const rolledBack = await fixture.state()
    assert.deepEqual(rolledBack.events, [...bodyWritten, "codec-entered", ...codec, ...closed])
    assertEmpty(rolledBack)
    await fixture.restart()
    assertEmpty(await fixture.state())
    assert.equal(await fixture.receipt("operation=issue-42", 404), "")
  }))

void test("a caught admission failure allows a subsequent domain write and commit", () =>
  withStore(async (fixture) => {
    const result = await fixture.mutate("incompatible-caught")
    assert(Schema.is(Success)(result))
    assert.deepEqual(result, { outcome: "Success", escaped, receipt: result.receipt })
    const rows = await fixture.state()

    assert.deepEqual(rows.events, [
      ...bodyWritten,
      "codec-entered",
      ...codec,
      "incompatible-caught",
      "domain-write-after-rejection",
      ...committed
    ])

    assertCommitted(rows, result.receipt)
    assert.equal(await fixture.receipt("operation=issue-42"), JSON.stringify(result.receipt))
  }))

const rollbackCases: Array<[string, ReturnType<typeof failure>, string[]]> = [
  [
    "payload-write-failure",
    failure("Fail", { tag: "SqliteWriteFailed" }),
    [...begin, ...codec, "job-written", "payload-write-failure-caught", ...closed]
  ],
  [
    "interrupt-after-writes",
    failure("Interrupt"),
    [...bodyWritten, "interrupt-requested", ...closed, "interrupt-joined"]
  ],
  ["typed", failure("Fail", { tag: "FixtureRejected" }), [...bodyWritten, ...closed]],
  ["defect", failure("Die", { expected: true }), [...bodyWritten, ...closed]],
  [
    "domain-write-defect",
    failure("Die", { expected: true }),
    [...bodyWritten, "domain-write-defect-caught", ...closed]
  ],
  [
    "invalid-clock",
    failure("Fail", { tag: "JobStoreProtocolError", reason: "invalid-artifact" }),
    [...bodyWritten, "codec-entered", ...codec, "invalid-clock-caught", ...closed]
  ],
  [
    "conflict",
    failure("Fail", { tag: "JobIntegrityConflict" }),
    [
      ...bodyWritten,
      "codec-entered",
      ...codec,
      "conflict-caught",
      "conflict-write-rejected",
      "conflict-body-returning",
      ...closed
    ]
  ],
  [
    "interrupt",
    failure("Interrupt"),
    [
      ...begin,
      "codec-suspended",
      "interrupt-requested",
      "codec-cancelled",
      "codec-exited",
      ...closed,
      "interrupt-joined"
    ]
  ]
]

for (const [mode, result, events] of rollbackCases) {
  void test(`${mode} rolls back and rejects escaped writes`, (t) =>
    withStore(async (fixture) => {
      const start = performance.now()
      const response = await fixture.mutate(mode)
      const elapsedMs = Math.round(performance.now() - start)
      assert.ok(elapsedMs < deadlineMs, "mutation must settle within the request deadline")
      t.diagnostic(`transaction request settled in ${elapsedMs} ms`)
      assert.deepEqual(response, { ...result, escaped })
      const rows = await fixture.state()
      assert.deepEqual(rows.events, events)
      assertEmpty(rows)
      assert.equal(await fixture.receipt("operation=issue-42", 404), "")
    }))
}

void test("the commit oracle rejects a fulfilled transaction that always rolls back", () =>
  withStore(async (fixture) => {
    const result = await fixture.mutate("negative-control")
    assert(Schema.is(Success)(result))
    assert.deepEqual(result, { outcome: "Success", escaped, receipt: result.receipt })
    const rows = await fixture.state()

    assert.deepEqual(rows.events, [
      ...bodyWritten,
      "owner-closed",
      "negative-native-rollback",
      ...committed.slice(1)
    ])

    assert.throws(() => assertCommitted(rows, result.receipt), {
      code: "ERR_ASSERTION",
      message: /^domain commit/
    })

    assertEmpty(rows)
    assert.equal(await fixture.receipt("operation=issue-42", 404), "")
  }))

void test("loss after the native barrier reconciles by operation ID through restart", () =>
  withStore(async (fixture) => {
    const lost = await fixture.loseResponse()
    assert.deepEqual(JSON.parse(lost.body), { outcome: "Unknown" })
    const original = await fixture.receipt("operation=issue-42")

    assert.equal(
      createHash("sha256").update(original).digest("base64"),
      lost.headers.get("x-fixture-ack-sha256")
    )

    const rows = await fixture.state()
    assert.deepEqual(rows.events, [...bodyWritten, ...committed])
    const receipt = parse(original)
    assert(Schema.is(Receipt)(receipt))
    assertCommitted(rows, receipt)
    assert.equal(await fixture.receipt("operation=unrelated", 404), "")
    assert.deepEqual(await fixture.state(), rows)

    await fixture.restart()
    const restarted = await fixture.state()
    assert.notEqual(restarted.epoch, rows.epoch)
    assert.deepEqual(restarted.events, [])
    assertCommitted(restarted, receipt)
    assert.equal(await fixture.receipt("operation=issue-42"), original)
    assert.deepEqual(await fixture.state(), restarted)
  }))

void test("the DO creates its lost response only after the held sync settles", () =>
  withStore(async (store) => {
    const lost = store.loseResponse("?hold-barrier")

    try {
      await withDeadline(
        "sync entry",
        Promise.race([
          store.barrierEntered,
          lost.then(() => {
            throw new Error("loss response preceded sync entry")
          })
        ])
      )
    } finally {
      store.releaseBarrier()
    }

    assert.deepEqual(JSON.parse((await lost).body), { outcome: "Unknown" })

    assert.deepEqual(
      store.observations,
      [
        { phase: "sync-entered" },
        { phase: "sync-released" },
        { phase: "response-created", trace: [...bodyWritten, ...committed] },
        { phase: "unknown-injected" }
      ],
      "barrier order: the DO must construct the response after sync settles"
    )
  }))

void test("forced DO abort resets the object and discards the open transaction", () =>
  withStore(async (fixture) => {
    const baseline = await fixture.mutate("commit")
    assert(Schema.is(Success)(baseline))
    const before = await fixture.state()
    assertCommitted(before, baseline.receipt)

    assert.deepEqual(await fixture.mutate("forced-abort", 503, "aborted-operation"), {
      outcome: "NativeAbortObserved"
    })

    const after = await fixture.state()
    assert.notEqual(after.epoch, before.epoch)
    assert.deepEqual(after.events, [])

    assert.deepEqual(
      fixture.observations,
      [
        {
          phase: "abort-after-writes",
          operationId: "aborted-operation",
          epoch: before.epoch,
          rows: { domain: 1, jobs: 1, payloads: 1, receipts: 1 },
          trace: bodyWritten
        }
      ],
      "abort phase: one witness from the open native callback after all four writes"
    )

    assertCommitted(after, baseline.receipt)
    assert.equal(await fixture.receipt("operation=aborted-operation", 404), "")
    assert.equal(await fixture.receipt("operation=issue-42"), JSON.stringify(baseline.receipt))
  }))
