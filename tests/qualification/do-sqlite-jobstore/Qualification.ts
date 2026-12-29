import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import * as Schema from "effect/Schema"
import * as Native from "../do-sqlite-atomicity/Native.ts"
import { Row } from "./Row.ts"

const deadlineMs = 5000
const bounded = Native.deadline(deadlineMs)
const { script } = await Native.bundleWorker(import.meta.dirname, deadlineMs)

type State = typeof State.Type

const State = Schema.Struct({
  epoch: Schema.String,
  objectId: Schema.String,
  now: Schema.Int,
  calls: Schema.Unknown,
  acknowledgments: Schema.Unknown,
  dropped: Schema.Unknown,
  rows: Schema.Array(Row),
  artifacts: Schema.Array(
    Schema.Struct({ jobId: Schema.String, payload: Schema.String, projection: Schema.String })
  )
})

type Claim = typeof Claim.Type

const Claim = Schema.Struct({
  ownership: Schema.Struct({
    jobId: Schema.String,
    leaseToken: Schema.String,
    leaseExpiresAt: Schema.Int,
    lifecycleVersion: Schema.Int
  }),
  snapshot: Schema.Struct({
    updatedAt: Schema.Int,
    policy: Schema.Struct({ leaseDurationMillis: Schema.Int })
  }),
  prepared: Schema.Struct({ producer: Schema.Struct({ operationId: Schema.String }) })
})

const Claimed = Schema.Struct({ _tag: Schema.Literal("Claimed"), claim: Claim })
const Page = Schema.Struct({ key: Schema.String, outcome: Schema.String, reads: Schema.Int })
const Registration = Schema.Struct({ nextAt: Schema.String })

const Ticks = Schema.Array(
  Schema.Struct({
    _tag: Schema.String,
    scheduledFor: Schema.String.pipe(Schema.optionalKey),
    jobId: Schema.String.pipe(Schema.optionalKey)
  })
)

const Failed = Schema.Array(
  Schema.Struct({
    _tag: Schema.Literal("Failed"),
    error: Schema.Struct({ commitKnowledge: Schema.String.pipe(Schema.optionalKey) })
  })
)

interface Host {
  call(path: string, body?: unknown): Promise<unknown>
  read<S extends Schema.Constraint>(schema: S, path: string, body?: unknown): Promise<S["Type"]>
  state(): Promise<State>
  restart(): Promise<void>
}

const withStore = (
  run: (host: Host) => Promise<void>,
  observer: Native.Observer = () => new Response(null, { status: 404 })
) =>
  Native.withStore(
    { name: "qualification-do-sqlite-jobstore", script, deadlineMs, observer },
    async (store) => {
      const call: Host["call"] = async (path, body) => {
        const response = await store.call(
          path,
          body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }
        )

        return JSON.parse(response.body)
      }

      // Narrow, never project away fields that the independent equality oracle checks.
      const read: Host["read"] = async (schema, path, body) => {
        const result = await call(path, body)
        assert(Schema.is(schema)(result), `Unexpected ${path} response: ${JSON.stringify(result)}`)

        return result
      }

      await run({ call, read, state: () => read(State, "/state"), restart: store.restart })
    }
  )

const seedInput = (operationId: string, options: object = {}) => ({
  operationId,
  queue: "invoices",
  artifact: "current",
  lease: "default",
  maxStalledCount: 1,
  maxFinalizedAttempts: 3,
  ...options
})

const seed = async (host: Host, operationId: string, options: object = {}, path = "/seed") => {
  const value = await host.read(
    Schema.Struct({ _tag: Schema.String, jobId: Schema.String }),
    path,
    seedInput(operationId, options)
  )

  assert.equal(value._tag, "Inserted")

  return value.jobId
}

const requestFor = (queue = "invoices", leaseToken = randomUUID()) => ({
  queue,
  supportedCatalog: [{ queue, name: "invoice.generate", version: 1 }],
  leaseToken
})

type Request = ReturnType<typeof requestFor>

const claim = async (host: Host, request: Request) => {
  const result = await host.read(Claimed, "/claim", request)

  return result.claim
}

const recover = (host: Host, queue: string, limit: number, now?: number) =>
  host.call(now === undefined ? "/recover" : `/recover?now=${now}`, { queue, limit })

void test("repeatable: repair alarm survives lost nudge and workerd restart without a new request", async () => {
  const fired = Promise.withResolvers<unknown>()

  await withStore(
    async (host) => {
      const before = await host.state()
      const repair = await host.read(Schema.Int, "/repeat", "repair")
      const registered = await host.read(Registration, "/repeat", "register")
      // Stop after durable registration, before shortening the repair deadline.
      assert.ok(repair > Date.now())
      await host.restart()

      const alarm = Schema.decodeUnknownSync(
        Schema.Struct({ epoch: Schema.String, page: Ticks, next: Schema.Int })
      )(await bounded("native repair alarm", fired.promise))

      assert.notEqual(alarm.epoch, before.epoch)
      assert.equal(alarm.page.length, 1)
      assert.equal(alarm.page[0]?._tag, "Enqueued")
      assert.equal(alarm.page[0]?.scheduledFor, registered.nextAt)
      assert.ok(alarm.next > repair && alarm.next < Date.now() + 2000)
      await host.restart()
      assert.deepEqual(await host.call("/repeat", "tick"), [])
      assert.equal((await host.state()).rows.length, 1)
    },
    async (request) => {
      assert.equal(new URL(request.url).pathname, "/alarm")
      fired.resolve(await request.json())

      return new Response(null, { status: 204 })
    }
  )
})

void test("repeatable: alarms use the invocation clock and reject invalid or overflowing deadlines", () =>
  withStore(async (host) => {
    const now = (await host.state()).now + 30_000
    const repair = await host.read(Schema.Int, `/repeat?now=${now}`, "protect")
    assert.equal(repair, now + 120_000)
    await seed(host, "alarm-clock", {}, `/seed?now=${now}`)
    const next = await host.read(Schema.Int, `/repeat?now=${now}`, "refresh")
    assert.equal(next, now + 1_000)

    for (const command of ["protect", "refresh"]) {
      assert.deepEqual(await host.call("/repeat?now=0", command), { error: "SchemaError" })

      assert.deepEqual(await host.call("/repeat?now=253402300799999", command), {
        error: "JobLifecycleError"
      })
    }

    assert.equal(await host.call(`/repeat?now=${now}`, "protect"), next)
  }))

void test("repeatable: an overflowing legacy lease recovery hint leaves the repair alarm intact", () =>
  withStore(async (host) => {
    const repair = await host.read(Schema.Int, "/repeat", "protect")
    const id = await seed(host, "legacy-expiry")
    await claim(host, requestFor())
    assert.equal(await host.call("/fixture-legacy-expiry", id), id)
    assert.deepEqual(await host.call("/repeat", "refresh"), { error: "JobLifecycleError" })
    assert.equal(await host.call("/repeat", "protect"), repair)
  }))

void test("repeatable: a later repair cannot overwrite availability, lease recovery or publication", () =>
  withStore(async (host) => {
    const now = (await host.state()).now
    await seed(host, "leased")
    const active = await claim(host, requestFor())
    const lease = await host.read(Schema.Int, "/repeat", "refresh")
    assert.equal(lease, active.ownership.leaseExpiresAt + 1_000)
    await seed(host, "earlier", { availableAt: now + 30_000 })
    const available = await host.read(Schema.Int, "/repeat", "refresh")
    assert.equal(available, now + 30_000)
    assert.ok(available < lease)
    await host.call("/repeat", "register")

    const [publication] = await Promise.all([
      host.read(Schema.Int, "/repeat", "refresh"),
      host.read(Schema.Int, "/repeat", "protect")
    ])

    assert.ok(publication < available)
    assert.equal(await host.call("/repeat", "protect"), publication)
  }))

void test("repeatable: bounded SQLite reads and durable rotation across 5000 due keys", () =>
  withStore(async (host) => {
    const first = await host.read(Page, "/repeat", "backlog")
    assert.equal(first.key, "bad0001")
    assert.equal(first.outcome, "Failed")
    await host.restart()
    const next = await host.read(Page, "/repeat", "resume")
    assert.equal(next.key, "bad0002")
    const tail = await host.read(Page, "/repeat", "tail")
    assert.equal(tail.key, "bad5000")
    const wrapped = await host.read(Page, "/repeat", "resume")
    assert.equal(wrapped.key, first.key)

    for (const page of [first, next, tail, wrapped]) {
      console.log(page.key, "rowsRead", page.reads)
      assert.ok(page.reads > 0 && page.reads < 100, `rowsRead: ${page.reads}`)
    }
  }))

void test("repeatable: calendar registration survives workerd restart in the named zone", () =>
  withStore(async (host) => {
    const before = (await host.state()).now
    const first = await host.read(Registration, "/repeat", "calendar")
    assert.ok(Date.parse(first.nextAt) > before)

    const local = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Warsaw",
      hour: "2-digit",
      minute: "2-digit"
    })

    assert.equal(local.format(Date.parse(first.nextAt)), "09:00")
    await host.restart()
    assert.deepEqual(await host.call("/repeat", "calendar"), first)
  }))

void test("repeatable: observation, due selection and publication use the invocation clock", () =>
  withStore(async (host) => {
    const registered = await host.read(Registration, "/repeat?now=70000", "register")
    assert.equal(Date.parse(registered.nextAt), 10_000)
    assert.deepEqual(await host.call("/repeat?now=9999", "tick"), [])
    const [published] = await host.read(Ticks, "/repeat?now=10020", "tick")
    assert.equal(published?._tag, "Enqueued")
    assert.equal(published.scheduledFor, registered.nextAt)
    const [row] = (await host.state()).rows
    assert.equal(row?.availableAt, 10_000)
    assert.equal(row.createdAt, 10_020)
    assert.equal(row.updatedAt, 10_020)
  }))

void test("repeatable: concurrent wakeups across a restart publish one claimable job", () =>
  withStore(async (host) => {
    const registered = await host.read(Registration, "/repeat", "register")
    await host.restart()

    const results = (
      await Promise.all([host.read(Ticks, "/repeat", "tick"), host.read(Ticks, "/repeat", "tick")])
    ).flat()

    const published = results.filter((item) => item._tag === "Enqueued")
    assert.equal(published.length, 1)
    assert(published[0])
    assert.equal(published[0].scheduledFor, registered.nextAt)
    const claimed = await claim(host, requestFor())
    assert.equal(claimed.ownership.jobId, published[0].jobId)
    assert.equal(claimed.prepared.producer.operationId, `repeat:invoice:1:${Date.parse(registered.nextAt)}`)

    assert.equal(
      (await host.read(Schema.Struct({ state: Schema.String }), "/repeat", "cancel")).state,
      "Cancelled"
    )

    await host.restart()
    assert.deepEqual(await host.call("/repeat", "tick"), [])
  }))

void test("repeatable: fenced rollback, lost publication sync and restart", () =>
  withStore(async (host) => {
    await host.call("/repeat", "register")
    const [rejected] = await host.read(Failed, "/repeat", "rollback")
    assert.equal(rejected?._tag, "Failed")
    assert.equal((await host.state()).rows.length, 0)
    const [lost] = await host.read(Failed, "/repeat", "lose")
    assert.equal(lost?._tag, "Failed")
    assert.equal(lost.error.commitKnowledge, "Unknown")
    await host.restart()
    assert.deepEqual(await host.call("/repeat", "tick"), [])
    assert.equal((await host.state()).rows.length, 1)
  }))

const finalization = (claimed: Claim, command: { _tag: string; code?: string } = { _tag: "Complete" }) => ({
  ownership: claimed.ownership,
  before: claimed.snapshot,
  finalization: command
})

const job = (state: State, id: string) => {
  const row = state.rows.find((row) => row.jobId === id)
  assert.ok(row, "persisted job missing")

  return row
}

const artifact = (state: State, id: string) => {
  const row = state.artifacts.find((row) => row.jobId === id)
  assert.ok(row, "persisted artifact missing")

  return row
}

const compareAscii = (left: string, right: string) => (left < right ? -1 : Number(left > right))
const persisted = (entry: State) => ({ rows: entry.rows, artifacts: entry.artifacts })

const expectTransition = (row: Row, state: string, version: number, attempts: number, stalls: number) => {
  assert.deepEqual(
    [row.state, row.lifecycleVersion, row.finalizedAttempts, row.stalledCount],
    [state, version, attempts, stalls]
  )

  if (state !== "Active") {
    assert.equal(row.leaseToken, null)
    assert.equal(row.leaseExpiresAt, null)
  }
}

const expectedSnapshot = (row: Row) => {
  const policy: unknown = JSON.parse(row.policy)
  assert(Schema.is(Schema.Struct({ maxAttempts: Schema.Int }))(policy))
  const { maxAttempts, ...config } = policy

  return {
    jobId: row.jobId,
    state: row.state,
    policy: { ...config, maxFinalizedAttempts: maxAttempts },
    availableAt: row.availableAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    finalizedAttempts: row.finalizedAttempts,
    stalledCount: row.stalledCount,
    lifecycleVersion: row.lifecycleVersion,
    leaseToken: row.leaseToken,
    leaseExpiresAt: row.leaseExpiresAt,
    completedAt: row.completedAt,
    lastFailureCode: row.lastFailureCode
  }
}

const expectClaim = (claimed: Claim, request: Request, initial: State, current: State, id: string) => {
  const row = job(current, id)
  const bytes = artifact(initial, id)
  assert.deepEqual(artifact(current, id), bytes)
  assert.equal(job(initial, id).policy, row.policy)
  assert.equal(row.leaseToken, request.leaseToken)

  assert.deepEqual(claimed.ownership, {
    jobId: id,
    leaseToken: request.leaseToken,
    leaseExpiresAt: row.leaseExpiresAt,
    lifecycleVersion: row.lifecycleVersion
  })

  assert.deepEqual(claimed.snapshot, expectedSnapshot(row), "claim must return the exact snapshot")
  assert.equal(row.leaseExpiresAt, row.updatedAt + claimed.snapshot.policy.leaseDurationMillis)
  assert.ok(row.updatedAt >= initial.now && row.updatedAt <= current.now)
  const data = "invoice:" + row.operationId
  const expectedBytes = Buffer.from(JSON.stringify(data))
  const expectedProjection = Buffer.from(JSON.stringify({ data, protected: {} }))
  assert.equal(bytes.payload, expectedBytes.toString("hex").toUpperCase())
  assert.equal(bytes.projection, expectedProjection.toString("hex").toUpperCase())

  assert.deepEqual(
    claimed.prepared,
    {
      catalog: { queue: row.queue, name: row.name, version: row.version },
      producer: {
        operation: row.operation,
        operationId: row.operationId,
        slot: row.slot
      },
      policy: claimed.snapshot.policy,
      ...(row.initialAvailableAt === null ? {} : { availableAt: row.initialAvailableAt }),
      encoded: {
        formatVersion: 1,
        payloadBytes: [...expectedBytes],
        semanticProjectionBytes: [...expectedProjection]
      }
    },
    "claim must bind the matching immutable artifact"
  )
}

const waitUntil = async (host: Host, target: number) => {
  const until = performance.now() + deadlineMs

  while (performance.now() < until) {
    const state = await host.state()

    if (state.now >= target) {
      return state
    }

    // The timer only paces reads of the worker clock.
    await delay(15)
  }

  assert.fail("The worker clock did not reach the target within the deadline")
}

void test("separate concurrent requests claim only one supported row and its exact artifact", () =>
  withStore(async (host) => {
    const unsupported = await seed(host, "unsupported", { artifact: "unsupported" })
    const other = await seed(host, "other-queue", { queue: "other" })
    const target = await seed(host, "contended")
    const initial = await host.state()
    const requests = [requestFor(), requestFor()] as const

    const results = await Promise.all(
      requests.map((request) =>
        host.read(
          Schema.Union([Claimed, Schema.Struct({ _tag: Schema.Literal("Empty") })]),
          "/claim",
          request
        )
      )
    )

    assert.deepEqual(results.map((result) => result._tag).sort(compareAscii), ["Claimed", "Empty"])
    const winner = results[0]?._tag === "Claimed" ? 0 : 1
    const losingToken = requests[winner === 0 ? 1 : 0].leaseToken
    const current = await host.state()
    assert.equal(current.objectId, initial.objectId)
    assert.equal(current.epoch, initial.epoch)
    assert.deepEqual(current.calls, { claim: 2, finalize: 0 })
    assert.deepEqual(current.acknowledgments, { claim: 1, finalize: 0 })
    expectTransition(job(current, target), "Active", 1, 0, 0)
    const won = results[winner]
    assert(won?._tag === "Claimed")
    expectClaim(won.claim, requests[winner], initial, current, target)
    assert.deepEqual(job(current, unsupported), job(initial, unsupported))
    assert.deepEqual(job(current, other), job(initial, other))
    assert.deepEqual(current.artifacts, initial.artifacts)

    assert.deepEqual(await host.call("/reconcile-claim", losingToken), {
      _tag: "NotOwned"
    })
  }))

void test("the worker clock gates queue-scoped bounded recovery, fresh claims and stale fencing", () =>
  withStore(async (host) => {
    const pending = [
      await seed(host, "expiry-a", { lease: "short" }),
      await seed(host, "expiry-b", { lease: "short" })
    ]

    const other = await seed(host, "expiry-other", { lease: "short", queue: "other" })
    const initial = await host.state()
    const claims = [await claim(host, requestFor()), await claim(host, requestFor())]
    assert.deepEqual(new Set(claims.map((entry) => entry.ownership.jobId)), new Set(pending))

    const [firstClaim, secondClaim] = claims.sort(
      (a, b) =>
        a.ownership.leaseExpiresAt - b.ownership.leaseExpiresAt ||
        compareAscii(a.ownership.jobId, b.ownership.jobId)
    )

    assert(firstClaim && secondClaim)
    const target = firstClaim.ownership.jobId
    const second = secondClaim.ownership.jobId
    const otherClaim = await claim(host, requestFor("other"))
    assert.equal(otherClaim.ownership.jobId, other)
    const active = await host.state()
    assert.ok(active.now < firstClaim.ownership.leaseExpiresAt)
    expectTransition(job(active, target), "Active", 1, 0, 0)
    assert.equal(await recover(host, "invoices", 1), 0, "unexpired leases must be skipped")
    const beforeExpiry = await host.state()

    assert.ok(
      beforeExpiry.now < firstClaim.ownership.leaseExpiresAt,
      "early recovery must run before the real expiry"
    )

    assert.deepEqual(persisted(beforeExpiry), persisted(active))

    const expired = await waitUntil(
      host,
      Math.max(
        firstClaim.ownership.leaseExpiresAt,
        secondClaim.ownership.leaseExpiresAt,
        otherClaim.ownership.leaseExpiresAt
      ) + 1_000
    )

    assert.deepEqual(persisted(expired), persisted(active), "expiry alone cannot finalize an attempt")
    const oldRequest = finalization(firstClaim)

    assert.deepEqual(await host.call("/finalize", oldRequest), {
      _tag: "JobOwnershipLost"
    })

    assert.deepEqual(await host.call("/reconcile-claim", firstClaim.ownership.leaseToken), {
      _tag: "InsufficientLease",
      ownership: firstClaim.ownership
    })

    for (const limit of [0, 501, 1.5]) {
      assert.deepEqual(await recover(host, "invoices", limit), {
        _tag: "JobStoreProtocolError",
        reason: "invalid-input"
      })
    }

    assert.deepEqual(persisted(await host.state()), persisted(expired))

    assert.equal(await recover(host, "invoices", 1), 1)
    const recovered = await host.state()
    const recoveredRow = job(recovered, target)
    expectTransition(recoveredRow, "Pending", 2, 0, 1)
    assert.ok(recoveredRow.updatedAt >= firstClaim.ownership.leaseExpiresAt + 1_000)
    assert.deepEqual(job(recovered, second), job(expired, second))
    assert.deepEqual(job(recovered, other), job(expired, other))
    const fresh = requestFor()
    assert.notEqual(fresh.leaseToken, firstClaim.ownership.leaseToken)
    const newClaim = await claim(host, fresh)
    const owned = await host.state()
    expectTransition(job(owned, target), "Active", 3, 0, 1)
    expectClaim(newClaim, fresh, recovered, owned, target)

    assert.deepEqual(await host.call("/reconcile-claim", firstClaim.ownership.leaseToken), {
      _tag: "NotOwned"
    })

    assert.deepEqual(
      await host.call("/finalize", oldRequest),
      {
        _tag: "JobOwnershipLost"
      },
      "old ownership must not finalize the new claim"
    )

    const valid = finalization(newClaim)

    for (const change of [
      { leaseToken: randomUUID() },
      { lifecycleVersion: valid.ownership.lifecycleVersion - 1 },
      { leaseExpiresAt: valid.ownership.leaseExpiresAt + 1 }
    ]) {
      assert.deepEqual(
        await host.call("/finalize", {
          ...valid,
          ownership: { ...valid.ownership, ...change },
          before: { ...valid.before, ...change }
        }),
        { _tag: "JobOwnershipLost" }
      )
    }

    const forged = { ...valid, before: { ...valid.before, stalledCount: 0 } }
    assert.deepEqual(await host.call("/finalize", forged), { _tag: "JobOwnershipLost" })
    assert.deepEqual(persisted(await host.state()), persisted(owned))

    assert.deepEqual(await host.call("/finalize", valid), { _tag: "Applied" })
    const finalized = await host.state()
    expectTransition(job(finalized, target), "Completed", 4, 1, 1)
    assert.equal(job(finalized, target).completedAt, job(finalized, target).updatedAt)
    assert.equal(job(finalized, target).policy, job(initial, target).policy)
    assert.deepEqual(finalized.artifacts, initial.artifacts)
    assert.equal(await recover(host, "invoices", 1), 1)
    assert.equal(await recover(host, "invoices", 1), 0)
    const end = await host.state()
    expectTransition(job(end, second), "Pending", 2, 0, 1)
    assert.deepEqual(job(end, other), job(expired, other), "recovery must stay in the requested queue")
  }))

void test("finalization limit counts attempts while stall limit and OutcomeUnknown do not", () =>
  withStore(async (host) => {
    const limited = await seed(host, "attempt-limit", { maxFinalizedAttempts: 1 })
    const active = await claim(host, requestFor())
    const before = await host.state()
    expectTransition(job(before, limited), "Active", 1, 0, 0)

    assert.deepEqual(await host.call("/finalize", finalization(active, { _tag: "OutcomeUnknown" })), {
      _tag: "JobStoreProtocolError",
      reason: "invalid-input"
    })

    assert.deepEqual(persisted(await host.state()), persisted(before))
    const retry = finalization(active, { _tag: "Retry", code: "temporary" })
    assert.deepEqual(await host.call("/finalize", retry), { _tag: "Applied" })
    const dead = await host.state()
    expectTransition(job(dead, limited), "Dead", 2, 1, 0)
    assert.equal(job(dead, limited).lastFailureCode, "temporary")
    assert.equal(job(dead, limited).completedAt, job(dead, limited).updatedAt)
    assert.deepEqual(dead.artifacts, before.artifacts)

    const stalled = await seed(host, "stall-limit", {
      lease: "short",
      maxStalledCount: 0
    })

    const expiredClaim = await claim(host, requestFor())

    const exact = finalization(expiredClaim, {
      _tag: "Dead",
      code: "stall_limit_exceeded"
    })

    const expired = await host.state()
    const recoveryAt = expiredClaim.ownership.leaseExpiresAt + 1_000
    expectTransition(job(expired, stalled), "Active", 1, 0, 0)
    assert.equal(await recover(host, "invoices", 500, recoveryAt), 1)
    const after = await host.state()
    expectTransition(job(after, stalled), "Dead", 2, 0, 1)
    assert.equal(job(after, stalled).lastFailureCode, "stall_limit_exceeded")
    assert.equal(job(after, stalled).completedAt, recoveryAt)
    assert.equal(job(after, stalled).updatedAt, recoveryAt)

    assert.deepEqual(await host.call("/reconcile-finalization", exact), {
      _tag: "OwnershipLost"
    })

    assert.deepEqual(persisted(await host.state()), persisted(after))
  }))

void test("finalize and reconcile reject invalid request ownership before reading SQLite", () =>
  withStore(async (host) => {
    const target = await seed(host, "validate-finalization")
    const active = await claim(host, requestFor())
    const exact = finalization(active)

    const pending = {
      ...exact,
      before: {
        ...exact.before,
        state: "Pending",
        leaseToken: null,
        leaseExpiresAt: null
      }
    }

    const inconsistent = {
      ...exact,
      ownership: { ...exact.ownership, leaseToken: randomUUID() }
    }

    const owned = await host.state()

    for (const path of ["/finalize", "/reconcile-finalization"]) {
      for (const input of [pending, inconsistent]) {
        assert.deepEqual(await host.call(path + "?read=unavailable", input), {
          _tag: "JobStoreProtocolError",
          reason: "invalid-input"
        })
      }
    }

    assert.deepEqual(persisted(await host.state()), persisted(owned))

    assert.deepEqual(await host.call("/reconcile-finalization?read=unavailable", exact), {
      _tag: "Unknown"
    })

    assert.deepEqual(await host.call("/reconcile-finalization", exact), {
      _tag: "StillOwned"
    })

    assert.deepEqual(persisted(await host.state()), persisted(owned))

    assert.equal(await host.call("/fixture-corrupt-policy", target), target)
    const corrupted = await host.state()

    for (const path of ["/finalize", "/reconcile-finalization"]) {
      assert.deepEqual(await host.call(path, exact), {
        _tag: "JobStoreProtocolError",
        reason: "invalid-artifact"
      })
    }

    assert.deepEqual(persisted(await host.state()), persisted(corrupted))
  }))

void test("lost claim and finalization reconcile exactly before and after workerd restart", () =>
  withStore(async (host) => {
    const target = await seed(host, "lost-responses", {
      maxFinalizedAttempts: 1,
      availableAt: 1
    })

    const initial = await host.state()
    const original = requestFor()
    assert.deepEqual(await host.call("/claim?ack=drop", original), { _tag: "Unknown" })
    const afterClaim = await host.state()
    assert.deepEqual(afterClaim.calls, { claim: 1, finalize: 0 })
    assert.deepEqual(afterClaim.acknowledgments, { claim: 1, finalize: 0 })
    assert.deepEqual(afterClaim.dropped, { claim: 1, finalize: 0 })
    expectTransition(job(afterClaim, target), "Active", 1, 0, 0)

    assert.deepEqual(await host.call("/reconcile-claim", randomUUID()), {
      _tag: "NotOwned"
    })

    const owned = await host.read(
      Schema.Struct({ _tag: Schema.String, claim: Claim }),
      "/reconcile-claim",
      original.leaseToken
    )

    assert.equal(owned._tag, "Owned")
    expectClaim(owned.claim, original, initial, afterClaim, target)
    assert.deepEqual(persisted(await host.state()), persisted(afterClaim))

    await host.restart()
    const restartedClaim = await host.state()
    assert.notEqual(restartedClaim.epoch, afterClaim.epoch)
    assert.equal(restartedClaim.objectId, afterClaim.objectId)
    assert.deepEqual(persisted(restartedClaim), persisted(afterClaim))
    assert.deepEqual(await host.call("/reconcile-claim", original.leaseToken), owned)
    assert.deepEqual((await host.state()).calls, { claim: 0, finalize: 0 })

    const exact = finalization(owned.claim, { _tag: "Retry", code: "temporary" })

    assert.deepEqual(await host.call("/reconcile-finalization", exact), {
      _tag: "StillOwned"
    })

    assert.deepEqual(await host.call("/finalize?ack=drop", exact), { _tag: "Unknown" })
    const terminal = await host.state()
    assert.deepEqual(terminal.calls, { claim: 0, finalize: 1 })
    assert.deepEqual(terminal.acknowledgments, { claim: 0, finalize: 1 })
    assert.deepEqual(terminal.dropped, { claim: 0, finalize: 1 })
    const row = job(terminal, target)
    expectTransition(row, "Dead", 2, 1, 0)
    assert.equal(row.policy, job(initial, target).policy)
    assert(row.finalizationReceipt)
    assert.deepEqual(JSON.parse(row.finalizationReceipt), exact)
    assert.deepEqual(terminal.artifacts, initial.artifacts)

    const assertExact = async () => {
      assert.deepEqual(await host.call("/reconcile-finalization", exact), {
        _tag: "Applied"
      })

      const wrongSnapshot = {
        ...exact,
        before: { ...exact.before, updatedAt: exact.before.updatedAt - 1 }
      }

      const wrongTransition = {
        ...exact,
        finalization: { _tag: "Dead", code: "temporary" }
      }

      const wrongCode = {
        ...exact,
        finalization: { _tag: "Retry", code: "different" }
      }

      // Different before/command that would independently plan the same terminal
      // row still cannot match the durable receipt. A different code also loses.
      for (const wrong of [wrongSnapshot, wrongTransition, wrongCode]) {
        assert.deepEqual(
          await host.call("/reconcile-finalization", wrong),
          {
            _tag: "OwnershipLost"
          },
          "terminal status alone (or an identical resulting row) cannot prove the original request"
        )
      }

      assert.deepEqual(await host.call("/reconcile-claim", original.leaseToken), {
        _tag: "NotOwned"
      })
    }

    await assertExact()
    assert.deepEqual(persisted(await host.state()), persisted(terminal))
    assert.deepEqual((await host.state()).calls, terminal.calls)

    await host.restart()
    const restartedFinalization = await host.state()
    assert.notEqual(restartedFinalization.epoch, terminal.epoch)
    assert.equal(restartedFinalization.objectId, terminal.objectId)
    assert.deepEqual(persisted(restartedFinalization), persisted(terminal))
    await assertExact()
    const end = await host.state()
    assert.deepEqual(persisted(end), persisted(terminal))
    assert.deepEqual(end.calls, { claim: 0, finalize: 0 })

    assert.equal(await host.call("/fixture-increment-terminal-version", target), target)
    const altered = await host.state()

    assert.deepEqual(job(altered, target), {
      ...row,
      lifecycleVersion: row.lifecycleVersion + 1
    })

    assert.deepEqual(
      await host.call("/reconcile-finalization", exact),
      {
        _tag: "OwnershipLost"
      },
      "matching receipt and terminal status cannot prove an altered persisted transition"
    )

    assert.deepEqual(persisted(await host.state()), persisted(altered))
  }))

void test("incompatible policies and invalid catalog selection do not write", () =>
  withStore(async (host) => {
    await seed(host, "incompatible", { lease: "incompatible" }, "/fixture-seed-legacy")
    const before = await host.state()
    const request = requestFor()

    assert.deepEqual(
      await host.call("/claim", {
        ...request,
        supportedCatalog: requestFor("other").supportedCatalog
      }),
      { _tag: "JobStoreProtocolError", reason: "invalid-input" }
    )

    assert.deepEqual(persisted(await host.state()), persisted(before))

    assert.deepEqual(await host.call("/claim", request), {
      _tag: "JobPolicyIncompatible",
      reserveMillis: 100,
      requiredMillis: 250
    })

    assert.deepEqual(persisted(await host.state()), persisted(before))
  }))

void test("pre-execution release clears exact ownership without finalizing or stalling", () =>
  withStore(async (host) => {
    const target = await seed(host, "release")
    const owned = await claim(host, requestFor())
    const before = await host.state()
    assert.deepEqual(await host.call("/release", owned.ownership), { _tag: "Applied" })
    const after = await host.state()
    expectTransition(job(after, target), "Pending", 2, 0, 0)
    assert.equal(job(after, target).availableAt, job(after, target).updatedAt)
    assert.deepEqual(after.artifacts, before.artifacts)

    assert.deepEqual(await host.call("/release", owned.ownership), {
      _tag: "JobOwnershipLost"
    })

    assert.deepEqual(persisted(await host.state()), persisted(after))
  }))

for (const operation of ["claim", "finalize", "reconcile-claim", "reconcile-finalization"]) {
  void test(`held native sync orders dropped ${operation}`, () => {
    const observations: unknown[] = []
    const firstObservation = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()

    const observer: Native.Observer = async (request) => {
      const phase = new URL(request.url).pathname.slice(1)
      const details = await request.json()
      assert(Schema.is(Schema.Record(Schema.String, Schema.Unknown))(details))
      observations.push({ ...details, phase })
      firstObservation.resolve()

      if (phase === "sync-held") {
        await bounded("release held sync", release.promise)
      }

      return new Response(null, { status: 204 })
    }

    return withStore(async (host) => {
      await seed(host, "held-sync")
      const { objectId } = await host.state()
      let request: Request | string | ReturnType<typeof finalization> = requestFor()

      if (operation === "reconcile-claim") {
        assert.deepEqual(await host.call("/claim?ack=drop", request), { _tag: "Unknown" })
        request = request.leaseToken
      } else if (operation !== "claim") {
        request = finalization(await claim(host, request))

        if (operation === "reconcile-finalization") {
          assert.deepEqual(await host.call("/finalize?ack=drop", request), {
            _tag: "Unknown"
          })
        }
      }

      const lost = host.call(`/${operation}?ack=drop&hold-sync`, request)

      try {
        await bounded("first barrier observation", Promise.race([firstObservation.promise, lost]))
      } finally {
        observations.push({ phase: "release" })
        release.resolve()
      }

      const result = await lost

      assert.deepEqual(
        observations,
        [
          { phase: "sync-held", operation, objectId },
          { phase: "release" },
          {
            phase: "response-created",
            operation,
            objectId,
            barrierPhase: "released",
            dropPhase: "released"
          }
        ],
        `barrier order: ${operation} drop and response creation must follow native sync and release`
      )

      assert.deepEqual(result, { _tag: "Unknown" })

      if (operation.startsWith("reconcile-")) {
        const before = persisted(await host.state())
        const confirmed = await host.read(Schema.Struct({ _tag: Schema.String }), `/${operation}`, request)
        assert.equal(confirmed._tag, operation === "reconcile-claim" ? "Owned" : "Applied")
        assert.deepEqual(persisted(await host.state()), before)
      }
    }, observer)
  })
}

void test("claim quarantines one corrupt due row and the next claim reaches healthy work", () =>
  withStore(async (host) => {
    const bad = await seed(host, "corrupt-head", { availableAt: 1 })
    assert.equal(await host.call("/fixture-corrupt-policy", bad), bad)

    assert.deepEqual(await host.call("/claim?ack=drop", requestFor()), {
      _tag: "Unknown"
    })

    const healthy = await seed(host, "healthy-next", { availableAt: 1 })
    assert.equal((await claim(host, requestFor())).ownership.jobId, healthy)
    const row = job(await host.state(), bad)
    expectTransition(row, "Isolated", 1, 0, 0)
    assert.equal(row.policy, "null")
    assert.equal(row.finalizationReceipt, null)
  }))

void test("the operation clock controls enqueue, due time and ownership at expiry", () =>
  withStore(async (host) => {
    const id = await seed(host, "operation-clock", {}, "/seed?now=10000")
    const row = job(await host.state(), id)
    assert.equal(row.createdAt, 10_000)
    assert.equal(row.availableAt, 10_000)
    assert.equal(row.updatedAt, 10_000)
    assert.deepEqual(await host.call("/claim?now=9999", requestFor()), { _tag: "Empty" })
    const { claim } = await host.read(Claimed, "/claim?now=10000", requestFor())
    const expiry = claim.ownership.leaseExpiresAt
    assert.equal(expiry, 10_000 + claim.snapshot.policy.leaseDurationMillis)
    const exact = finalization(claim)

    assert.deepEqual(await host.call(`/reconcile-finalization?now=${expiry - 1}`, exact), {
      _tag: "StillOwned"
    })

    assert.deepEqual(await host.call(`/finalize?now=${expiry}`, exact), { _tag: "JobOwnershipLost" })
    assert.equal(await recover(host, "invoices", 1, expiry), 0)
    assert.equal(await recover(host, "invoices", 1, expiry + 999), 0)
    assert.equal(await recover(host, "invoices", 1, expiry + 1_000), 1)
  }))

void test("invalid transaction clock samples fail without claiming or isolating a job", () =>
  withStore(async (host) => {
    await seed(host, "bad-time", { availableAt: 1 })
    const before = await host.state()

    for (const now of [0, -1, 1.5, 253_402_300_800_000, NaN]) {
      assert.deepEqual(await host.call(`/claim?now=${now}`, requestFor()), {
        _tag: "JobStoreProtocolError",
        reason: "invalid-artifact"
      })
    }

    assert.deepEqual(persisted(await host.state()), persisted(before))
  }))

void test("invalid or backward post-commit clock samples leave the durable claim unknown", () =>
  withStore(async (host) => {
    for (const afterSync of [0, 9_999, 10_000.5, 253_402_300_800_000, NaN]) {
      const id = await seed(host, `post-commit-${afterSync}`, {}, "/seed?now=10000")
      const request = requestFor()

      assert.deepEqual(await host.call(`/claim?now=10000&afterSync=${afterSync}`, request), {
        _tag: "Unknown"
      })

      const row = job(await host.state(), id)
      assert.equal(row.state, "Active")
      assert.equal(row.leaseToken, request.leaseToken)
      assert.equal(row.updatedAt, 10_000)
    }
  }))

void test("claim and reconciliation recheck the inclusive response reserve after sync", () =>
  withStore(async (host) => {
    await seed(host, "reserve", { lease: "reserve-250" }, "/seed?now=10000")
    const request = requestFor()
    assert.deepEqual(await host.call("/claim?now=10000&afterSync=10001", request), { _tag: "Unknown" })
    const token = request.leaseToken

    const owned = await host.read(
      Schema.Struct({ _tag: Schema.Literal("Owned"), claim: Claim }),
      "/reconcile-claim?now=10000",
      token
    )

    assert.deepEqual(await host.call("/reconcile-claim?now=10000&afterSync=10001", token), {
      _tag: "InsufficientLease",
      ownership: owned.claim.ownership
    })

    assert.deepEqual(await host.call("/reconcile-claim?now=10000&afterSync=0", token), { _tag: "Unknown" })
    await seed(host, "reserve-equal", { lease: "reserve-250" }, "/seed?now=10000")
    const equal = await host.read(Claimed, "/claim?now=10000", requestFor())
    assert.equal(equal.claim.ownership.leaseExpiresAt, 10_350)
  }))

void test("claim reconciliation accounts for lease time spent at the acknowledgement barrier", () => {
  const entered = Promise.withResolvers()
  const released = Promise.withResolvers<void>()

  return withStore(
    async (host) => {
      await seed(host, "expires-during-reconciliation", {
        lease: "short",
        availableAt: 1
      })

      const active = await claim(host, requestFor())
      const reconciled = host.call("/reconcile-claim?hold-sync", active.ownership.leaseToken)

      try {
        assert.equal(
          await bounded("reconciliation barrier entry", Promise.race([entered.promise, reconciled])),
          "held"
        )

        await waitUntil(host, active.ownership.leaseExpiresAt)
      } finally {
        released.resolve()
      }

      assert.deepEqual(await reconciled, {
        _tag: "InsufficientLease",
        ownership: active.ownership
      })

      assert.equal(job(await host.state(), active.ownership.jobId).state, "Active")
    },
    async (request) => {
      if (new URL(request.url).pathname === "/sync-held") {
        entered.resolve("held")
        await bounded("release held reconciliation", released.promise)
      }

      return new Response(null, { status: 204 })
    }
  )
})

// Acquire three real leases one millisecond apart without modifying their stored fences.
const boundaryClaims = async (host: Host) => {
  const claims = []

  for (const now of [10_000, 10_001, 10_002]) {
    await seed(host, `boundary-${now}`, {}, `/seed?now=${now}`)
    const { claim } = await host.read(Claimed, `/claim?now=${now}`, requestFor())
    claims.push(claim.ownership)
  }

  const [first, second, third] = claims
  assert(first && second && third)
  assert.equal(first.leaseExpiresAt, second.leaseExpiresAt - 1)
  assert.equal(third.leaseExpiresAt, second.leaseExpiresAt + 1)

  return {
    expired: first.jobId,
    equal: second.jobId,
    future: third.jobId,
    now: second.leaseExpiresAt + 1_000
  }
}

void test("a bounded recovery batch isolates corrupt expired metadata and recovers its healthy neighbor", () =>
  withStore(async (host) => {
    const { expired, equal, future, now } = await boundaryClaims(host)
    assert.equal(await host.call("/fixture-corrupt-policy", expired), expired)
    assert.equal(await host.call("/fixture-corrupt-policy", future), future)
    assert.equal(await recover(host, "invoices", 3, now), 2)
    const state = await host.state()
    expectTransition(job(state, expired), "Isolated", 2, 0, 0)
    assert.equal(job(state, expired).updatedAt, now)
    expectTransition(job(state, equal), "Pending", 2, 0, 1)
    expectTransition(job(state, future), "Active", 1, 0, 0)
  }))

const recoveryFailures = [
  ["sql", { _tag: "SqliteStoreUnavailable", commitKnowledge: "Unknown" }],
  ["fence", { _tag: "JobStoreProtocolError", reason: "invalid-artifact" }]
] as const

for (const [fault, expected] of recoveryFailures) {
  void test(`recovery rolls back its first update after a second-row ${fault} failure`, () =>
    withStore(async (host) => {
      const ids = [
        await seed(host, "rollback-a", { lease: "short" }),
        await seed(host, "rollback-b", { lease: "short" })
      ]

      const claims = [await claim(host, requestFor()), await claim(host, requestFor())]
      assert.deepEqual(new Set(claims.map((value) => value.ownership.jobId)), new Set(ids))

      const [first, second] = claims
        .map((value) => value.ownership)
        .sort((a, b) => a.leaseExpiresAt - b.leaseExpiresAt || compareAscii(a.jobId, b.jobId))

      assert(first && second)
      assert.equal(await host.call("/fixture-fail-second-recovery", fault), "installed")
      const before = await host.state()
      const recoveryAt = second.leaseExpiresAt + 1_000

      assert.deepEqual(
        before.rows
          .filter(
            (row) =>
              row.queue === "invoices" &&
              row.state === "Active" &&
              row.leaseExpiresAt !== null &&
              row.leaseExpiresAt <= recoveryAt - 1_000
          )
          .map((row) => row.jobId)
          .sort(compareAscii),
        ids.sort(compareAscii)
      )

      assert.deepEqual(await recover(host, "invoices", 2, recoveryAt), expected)
      const after = await host.state()
      assert.equal(after.objectId, before.objectId)
      assert.equal(after.epoch, before.epoch)
      assert.equal(job(after, second.jobId).state, "Active")
      assert.equal(job(after, first.jobId).state, "Active", "first update leaked from failed batch")
      assert.deepEqual(persisted(after), persisted(before))
    }))
}

void test("recovery includes expiry plus exactly 1,000 ms and writes the actual observation time", () =>
  withStore(async (host) => {
    const { expired, equal, future, now } = await boundaryClaims(host)
    const before = await host.state()

    for (const id of [expired, equal, future]) {
      expectTransition(job(before, id), "Active", 1, 0, 0)
    }

    assert.equal(await recover(host, "invoices", 3, now), 2)
    const after = await host.state()

    assert.deepEqual(job(after, future), job(before, future))
    assert.deepEqual(after.artifacts, before.artifacts)

    const recoveredRow = (id: string) => ({
      ...job(before, id),
      state: "Pending",
      lifecycleVersion: 2,
      stalledCount: 1,
      leaseToken: null,
      leaseExpiresAt: null,
      updatedAt: now
    })

    assert.deepEqual(job(after, expired), recoveredRow(expired))
    assert.deepEqual(job(after, equal), recoveredRow(equal))
  }))

void test("new incompatible job leaves no queue head or payload, including after restart", () =>
  withStore(async (host) => {
    const before = await host.state()
    assert.deepEqual(persisted(before), { rows: [], artifacts: [] })

    assert.deepEqual(await host.call("/seed", seedInput("review-incompatible", { lease: "incompatible" })), {
      _tag: "JobPolicyIncompatible",
      reserveMillis: 100,
      requiredMillis: 250
    })

    assert.deepEqual(persisted(await host.state()), persisted(before))
    await host.restart()
    const after = await host.state()
    assert.notEqual(after.epoch, before.epoch)
    assert.equal(after.objectId, before.objectId)
    assert.deepEqual(persisted(after), persisted(before))

    const compatible = await seed(host, "review-compatible")
    const inserted = await host.state()

    assert.deepEqual(
      inserted.rows.map((row) => row.jobId),
      [compatible]
    )

    assert.deepEqual(
      inserted.artifacts.map((row) => row.jobId),
      [compatible]
    )

    const request = requestFor()
    expectClaim(await claim(host, request), request, inserted, await host.state(), compatible)
  }))

void test("incompatible replay retains the first route, policy, availability and artifact", () =>
  withStore(async (host) => {
    for (const [operationId, first, replay] of [
      ["triage-retained", { availableAt: undefined }, {}],
      ["triage-retained-available", { availableAt: 123 }, { availableAt: 456 }]
    ] as const) {
      const id = await seed(host, operationId, first)
      const before = await host.state()

      if (first.availableAt !== undefined) {
        assert.equal(job(before, id).availableAt, first.availableAt)
        assert.equal(job(before, id).initialAvailableAt, first.availableAt)
      }

      assert.deepEqual(
        await host.call(
          "/seed",
          seedInput(operationId, {
            queue: "other",
            lease: "incompatible",
            maxStalledCount: 2,
            maxFinalizedAttempts: 5,
            ...replay
          })
        ),
        { _tag: "AlreadyPresent", jobId: id }
      )

      assert.deepEqual(persisted(await host.state()), persisted(before))
      await host.restart()
      assert.deepEqual(persisted(await host.state()), persisted(before))
    }
  }))

void test("SQLite admission and claim require a representable recovery time", () =>
  withStore(async (host) => {
    const maximumMillis = 253_402_300_799_999
    const latest = maximumMillis - 1_000 - 90_000

    assert.deepEqual(await host.call(`/seed?now=${latest + 1}`, seedInput("too-late")), {
      _tag: "JobPolicyIncompatible"
    })

    assert.deepEqual(persisted(await host.state()), { rows: [], artifacts: [] })
    const id = await seed(host, "latest", {}, `/seed?now=${latest}`)
    const before = await host.state()

    assert.deepEqual(await host.call(`/claim?now=${latest + 1}`, requestFor()), {
      _tag: "JobPolicyIncompatible"
    })

    assert.deepEqual(persisted(await host.state()), persisted(before))
    const { claim } = await host.read(Claimed, `/claim?now=${latest}`, requestFor())
    assert.equal(claim.ownership.leaseExpiresAt, maximumMillis - 1_000)
    assert.equal(await recover(host, "invoices", 1, maximumMillis), 1)
    assert.equal(job(await host.state(), id).updatedAt, maximumMillis)
  }))

void test("new admission requires an inclusive response reserve and representable SQLite lease expiry", () =>
  withStore(async (host) => {
    const before = await host.state()
    assert.ok(before.now > 0, "positive time must make a maximumMillis lease overflow")

    assert.deepEqual(await host.call("/seed", seedInput("reserve-249", { lease: "reserve-249" })), {
      _tag: "JobPolicyIncompatible",
      reserveMillis: 249,
      requiredMillis: 250
    })

    assert.deepEqual(await host.call("/seed", seedInput("overflow", { lease: "overflow" })), {
      _tag: "JobPolicyIncompatible"
    })

    assert.deepEqual(persisted(await host.state()), persisted(before))
    const ids = []

    for (const reserve of [250, 251]) {
      const lease = "reserve-" + reserve
      const id = await seed(host, lease, { lease })
      ids.push(id)
      const state = await host.state()

      const policy = Schema.decodeSync(
        Schema.fromJsonString(
          Schema.Struct({
            leaseDurationMillis: Schema.Int,
            attemptTimeoutMillis: Schema.Int
          })
        )
      )(job(state, id).policy)

      assert.equal(policy.leaseDurationMillis - policy.attemptTimeoutMillis, reserve)
      assert.ok(artifact(state, id).payload.length > 0)
    }

    const state = await host.state()
    const sorted = [...ids].sort(compareAscii)
    assert.deepEqual(state.rows.map((row) => row.jobId).sort(compareAscii), sorted)
    assert.deepEqual(state.artifacts.map((row) => row.jobId).sort(compareAscii), sorted)
  }))
