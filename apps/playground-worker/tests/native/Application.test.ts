// @effect-diagnostics unstableApiUsage:off
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Test from "@alchemy.run/test/Bun"
import { Pool } from "pg"
import { migrations } from "../../src/persistence/MigrationRegistry.js"
import WebSocket from "ws"
import { Schema } from "effect"
import { SandboxView } from "@effect-jobs/playground-contracts/Sandbox"
import { JobPage } from "@effect-jobs/playground-contracts/Jobs"
import * as Cookies from "@effect-jobs/playground-contracts/Cookies"
import { Signal } from "@effect-jobs/playground-contracts/LiveProtocol"
import { ScenarioResult } from "@effect-jobs/playground-contracts/Scenarios"
import { afterAll, expect } from "bun:test"
import { Effect, Schedule } from "effect"
import * as HttpClient from "effect/http/HttpClient"
import Stack from "./ApplicationStack.js"
import * as OperatorProbe from "../integration/OperatorProbe.js"
import { JobOperatorResult } from "@effect-jobs/playground-contracts/Operators"
import { routes } from "@effect-jobs/playground-contracts/Routes"

const api = Test.make({
  providers: Cloudflare.providers(),
  dev: true,
  sidecar: { omitEnv: ["CLOUDFLARE_"] }
})
const pool = new Pool({
  connectionString: process.env.PG_connectionString,
  max: 2,
  connectionTimeoutMillis: 2000,
  statement_timeout: 5000
})
const databaseReady = api.beforeAll(
  Effect.promise(async () => {
    await pool.query("SELECT 1")
    await pool.query('CREATE SCHEMA "native_application"')
    for (const migration of migrations("native_application")) {
      await pool.query(migration.sql)
    }
  })
)
const stack = api.beforeAll(Effect.andThen(databaseReady, api.deploy(Stack)))
const url = stack.pipe(
  Effect.flatMap((value) => {
    if (value.url === undefined) {
      return Effect.die("Native Worker URL missing")
    }
    const address = new URL(value.url)
    if (address.port !== new URL(process.env.ORIGIN!).port) {
      return Effect.die("Native Worker URL did not match configured loopback port")
    }
    address.hostname = "127.0.0.1"
    return Effect.succeed(address.origin)
  })
)

api.test(
  "serves the actual application through native bindings",
  Effect.gen(function* () {
    const response = yield* HttpClient.get(`${yield* url}/native-ready`).pipe(
      Effect.filterOrFail(
        (response) => response.status === 200,
        () => "native HTTP pending"
      ),
      Effect.retry({ times: 30, schedule: Schedule.spaced("100 millis") })
    )
    expect(yield* response.text).toBe("native application ready")
    const layout = yield* stack
    expect(layout.namespaces).toEqual([
      "Commerce",
      "Communications",
      "DemoGenerator",
      "Gateway",
      "Media",
      "Private",
      "SandboxLive"
    ])
    yield* Effect.promise(() =>
      Bun.write(
        process.env.NATIVE_EVIDENCE_DIRECTORY! + "/native-layout.json",
        JSON.stringify(
          {
            nativeUrl: layout.url,
            testedUrl: process.env.ORIGIN,
            namespaces: layout.namespaces
          },
          null,
          2
        )
      )
    )
  }),
  { timeout: 20000 }
)
const origin = () => process.env.ORIGIN!
const post = (path: string, actor?: Actor, body?: unknown, token?: string) =>
  fetch(origin() + path, {
    method: "POST",
    headers: {
      Origin: origin(),
      "Content-Type": "application/json",
      ...(actor
        ? { Cookie: actor.cookie, "X-Playground-CSRF": token ?? actor.token }
        : {})
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  })
interface Actor {
  sandbox: SandboxView
  cookie: string
  token: string
}
const issue = async (): Promise<Actor> => {
  const response = await post("/api/sandbox/issue")
  expect(response.status).toBe(200)
  const cookies = response.headers.getSetCookie()
  expect(
    cookies.some(
      (value) => value.includes("HttpOnly") && value.includes("SameSite=Strict")
    )
  ).toBe(true)
  return {
    sandbox: Schema.decodeUnknownSync(SandboxView)(await response.json()),
    cookie: cookies.map((value) => value.split(";")[0]).join("; "),
    token: cookies
      .find((value) => value.startsWith(Cookies.names(origin(), true).csrf + "="))!
      .split(";")[0]!
      .split("=")[1]!
  }
}
api.test(
  "commits operator state with its receipt and reconciles a lost commit response",
  Effect.promise(async () => {
    const owner = await issue()
    const { ref } = owner.sandbox
    const credentialName = Cookies.names(origin(), true).credential
    const credential = owner.cookie
      .split("; ")
      .find((cookie) => cookie.startsWith(credentialName + "="))!
      .slice(credentialName.length + 1)
    const config = {
      localPrivate: true,
      connectionString: process.env.PG_connectionString!,
      schema: "native_application",
      encryptionKey: process.env.ENCRYPTION_KEY!,
      fingerprintKey: process.env.FINGERPRINT_KEY!,
      cursorKey: process.env.CURSOR_KEY!
    }

    for (const variant of ["acknowledged", "lost"] as const) {
      const jobId = await Effect.runPromise(OperatorProbe.seed(config, ref))
      const command = {
        sandbox: ref,
        requestId: crypto.randomUUID(),
        jobId,
        expectedState: "Pending",
        expectedLifecycleVersion: 0,
        action: "cancel"
      } as const
      if (variant === "acknowledged") {
        const response = await post(routes.operator, owner, command)
        expect(response.status).toBe(200)
        expect(
          Schema.decodeUnknownSync(JobOperatorResult)(await response.json())
        ).toMatchObject({
          _tag: "Committed",
          resultJobId: jobId
        })
      } else {
        const unknown = await Effect.runPromise(
          OperatorProbe.lostCommit(config, credential, command)
        )
        expect(unknown).toMatchObject({
          _tag: "OutcomeUnknown",
          requestId: command.requestId
        })
      }

      // Read the original receipt through a separate invocation without resending the write.
      const response = await post(routes.operatorReceipt, owner, {
        sandbox: ref,
        requestId: command.requestId
      })
      expect(response.status).toBe(200)
      expect(
        Schema.decodeUnknownSync(JobOperatorResult)(await response.json())
      ).toMatchObject({
        _tag: "Committed",
        requestId: command.requestId,
        resultJobId: jobId,
        resultState: "Cancelled",
        resultLifecycleVersion: 1
      })
      const { rows } = await pool.query(
        `SELECT j.state, j.lifecycle_version::int AS version, j.xmin = r.xmin AS atomic
         FROM native_application.jobs j
         JOIN native_application.command_receipts r
           ON r.sandbox_id=$2 AND r.generation=$3 AND r.operation='Operator' AND r.request_id=$4
         WHERE j.id=$1`,
        [jobId, ref.sandboxId, ref.generation, command.requestId]
      )
      expect(rows).toEqual([{ state: "Cancelled", version: 1, atomic: true }])
    }
  }),
  { timeout: 20000 }
)
const waitUntil = async (
  predicate: () => Promise<boolean>,
  label: string,
  timeout = 15000
) => {
  const deadline = Date.now() + timeout
  while (!(await predicate())) {
    if (Date.now() >= deadline) {
      throw new Error(label)
    }
    await Bun.sleep(100)
  }
}
const query = (actor: Actor) =>
  `/api/jobs?sandboxId=${actor.sandbox.ref.sandboxId}&generation=${actor.sandbox.ref.generation}&limit=50`
const connect = async (
  actor: Actor,
  address = origin().replace("http:", "ws:") + "/api/changes"
) => {
  const socket = new WebSocket(address, {
    headers: { Cookie: actor.cookie, Origin: origin() }
  })
  const frames: Array<Signal> = []
  let closed: number | undefined
  let failure: Error | undefined
  let upgradeStatus: number | undefined
  socket.on("upgrade", (response) => {
    upgradeStatus = response.statusCode
  })
  socket.on("message", (data) => {
    const bytes = Array.isArray(data)
      ? Buffer.concat(data)
      : data instanceof ArrayBuffer
        ? Buffer.from(data)
        : data
    const signal = Schema.decodeUnknownSync(Signal, { onExcessProperty: "error" })(
      JSON.parse(bytes.toString("utf8"))
    )
    frames.push(signal)
    socket.send(JSON.stringify({ kind: "ack", sequence: signal.sequence }))
  })
  socket.on("close", (code) => {
    closed = code
  })
  socket.on("error", (error) => {
    failure = error
  })
  await waitUntil(async () => {
    if (failure) {
      throw failure
    }
    return frames.length > 0
  }, "native socket admission")
  expect(upgradeStatus).toBe(101)
  return { socket, frames, closed: () => closed }
}
api.test(
  "preserves actual PG authority, postcommit hints, queues and generation fencing",
  Effect.promise(async () => {
    const owner = await issue()
    const foreign = await issue()
    const deniedUpgrade = await fetch(origin() + routes.changes, {
      headers: { Origin: origin(), Upgrade: "websocket" },
      signal: AbortSignal.timeout(5000)
    })
    expect(deniedUpgrade.status).toBe(503)
    expect(await deniedUpgrade.json()).toEqual({ code: "unavailable" })
    const foreignOriginUpgrade = await fetch(origin() + routes.changes, {
      headers: {
        Origin: "https://foreign.example",
        Upgrade: "websocket",
        Cookie: owner.cookie
      },
      signal: AbortSignal.timeout(5000)
    })
    expect(foreignOriginUpgrade.status).toBe(400)
    expect(await foreignOriginUpgrade.json()).toEqual({ code: "invalid-request" })
    expect((await post("/api/scenarios", owner, {}, "wrong")).status).toBe(400)
    expect(
      (await fetch(origin() + query(owner), { headers: { Cookie: foreign.cookie } }))
        .status
    ).toBe(404)
    expect(
      (
        await fetch(origin() + "/api/demo/control", {
          method: "POST",
          headers: { Origin: origin() }
        })
      ).status
    ).toBe(404)
    const peer = await connect(owner)
    try {
      expect(peer.frames[0]).toMatchObject({
        kind: "ready",
        sandbox: owner.sandbox.ref,
        sequence: 1
      })
      const command = {
        sandbox: owner.sandbox.ref,
        requestId: "native-atomic",
        scenario: "success",
        count: 6
      }
      const response = await post("/api/scenarios", owner, command)
      expect(response.status).toBe(200)
      const result = Schema.decodeUnknownSync(ScenarioResult)(await response.json())
      expect(result._tag).toBe("Committed")
      if (result._tag !== "Committed") {
        throw new Error("native commit not acknowledged")
      }
      const receipt = await post("/api/scenarios/receipt", owner, {
        sandbox: owner.sandbox.ref,
        requestId: command.requestId
      })
      expect(await receipt.json()).toEqual(result)
      const counts = await pool.query(
        `SELECT (SELECT count(*) FROM native_application.associations WHERE sandbox_id=$1 AND job_id=ANY($2))::int AS jobs, (SELECT count(*) FROM native_application.command_receipts WHERE sandbox_id=$1 AND request_id=$3)::int AS receipts`,
        [owner.sandbox.ref.sandboxId, result.jobIds, command.requestId]
      )
      expect(counts.rows[0]).toEqual({ jobs: 6, receipts: 1 })
      await waitUntil(
        async () => peer.frames.some((frame) => frame.reason === "jobs-changed"),
        "postcommit dirty hint"
      )
      await waitUntil(
        async () =>
          (
            await pool.query(
              "SELECT count(*)::int AS n FROM native_application.jobs WHERE id=ANY($1) AND state='Completed'",
              [result.jobIds]
            )
          ).rows[0].n === 6,
        "four native queue callbacks did not complete"
      )
      const projection = Schema.decodeUnknownSync(JobPage)(
        await (
          await fetch(origin() + query(owner), { headers: { Cookie: owner.cookie } })
        ).json()
      )
      expect(JSON.stringify(projection)).not.toMatch(
        /ciphertext|fingerprint|payload|leaseToken|synthetic private export/
      )
      expect(
        result.jobIds.every((id) => projection.items.some((job) => job.jobId === id))
      ).toBe(true)
      expect(new Set(peer.frames.map((frame) => frame.sequence)).size).toBe(
        peer.frames.length
      )
      const reset = await post("/api/sandbox/reset", owner, {
        sandbox: owner.sandbox.ref,
        requestId: "native-reset"
      })
      expect(reset.status).toBe(200)
      await waitUntil(
        async () => peer.closed() === 4003,
        "old generation socket was not revoked"
      )
      expect(
        (await fetch(origin() + query(owner), { headers: { Cookie: owner.cookie } }))
          .status
      ).toBe(409)
    } finally {
      if (peer.socket.readyState === WebSocket.OPEN) {
        await new Promise<void>((resolve) => {
          peer.socket.once("close", () => resolve())
          peer.socket.close()
        })
      }
    }
    const viewers: Array<Awaited<ReturnType<typeof connect>>> = []
    try {
      for (let i = 0; i < 16; i++) {
        viewers.push(await connect(foreign))
      }
      const denied = await connect(foreign).then(
        () => false,
        () => true
      )
      expect(denied).toBe(true)
      viewers[0]!.socket.send(JSON.stringify({ kind: "ack", sequence: 0 }))
      viewers[1]!.socket.send("x".repeat(1025))
      await waitUntil(
        async () => viewers[0]!.closed() === 4008 && viewers[1]!.closed() === 4008,
        "invalid ACK/message bounds"
      )
      await pool.query(
        "UPDATE native_application.sandboxes SET expires_at=floor(extract(epoch FROM clock_timestamp())*1000)::bigint-1 WHERE sandbox_id=$1",
        [foreign.sandbox.ref.sandboxId]
      )
      await waitUntil(
        async () => viewers.slice(2).every((viewer) => viewer.closed() === 4003),
        "native viewer expiry"
      )
    } finally {
      await Promise.all(
        viewers
          .filter((viewer) => viewer.socket.readyState === WebSocket.OPEN)
          .map(
            (viewer) =>
              new Promise<void>((resolve) => {
                viewer.socket.once("close", () => resolve())
                viewer.socket.close()
              })
          )
      )
    }
  }),
  { timeout: 45000 }
)

api.test(
  "hibernates the production live implementation with retained socket attachments",
  Effect.gen(function* () {
    const base = (yield* stack).lifecycleUrl
    if (!base) {
      return yield* Effect.die("Native lifecycle URL missing")
    }
    const address = base.replace("localhost", "127.0.0.1")
    yield* Effect.promise(async () => {
      const actor = await issue()
      const peer = await connect(actor, address.replace("http:", "ws:") + "/probe/socket")
      let resumed: Awaited<ReturnType<typeof connect>> | undefined
      try {
        const before = await (await fetch(address + "/probe/activation")).text()
        await Bun.sleep(150)
        // Quiesce only this diagnostic object's real native callback. Production
        // keeps its five-second reconciliation; no fake clock or alarm is used.
        expect((await fetch(address + "/probe/pause")).status).toBe(204)
        await Bun.sleep(12000)
        const afterIdle = await (await fetch(address + "/probe/activation")).text()
        expect(afterIdle).not.toBe(before)
        expect(peer.closed()).toBeUndefined()
        const previousFrames = peer.frames.length
        resumed = await connect(actor, address.replace("http:", "ws:") + "/probe/socket")
        await waitUntil(
          async () => peer.frames.length > previousFrames,
          "native attachment sequence did not survive reconstruction"
        )
        expect(peer.frames.at(-1)!.sandbox).toEqual(actor.sandbox.ref)
      } finally {
        for (const connection of [peer, resumed]) {
          if (connection?.socket.readyState === WebSocket.OPEN) {
            await new Promise<void>((resolve) => {
              connection.socket.once("close", () => resolve())
              connection.socket.close()
            })
          }
        }
      }
    })
  }),
  { timeout: 30000 }
)

api.test(
  "closes actual per-call PG resources on success, defect and interrupted SQL",
  Effect.gen(function* () {
    const base = (yield* stack).lifecycleUrl
    if (!base) {
      return yield* Effect.die("Native lifecycle URL missing")
    }
    for (const path of ["/success", "/defect", "/interruption"]) {
      const request = HttpClient.get(base.replace("localhost", "127.0.0.1") + path).pipe(
        Effect.flatMap((response) => response.text)
      )
      // Observe the actual query on a second connection. A failure before
      // dispatch would also leave no session after the response.
      const observeSleep = Effect.gen(function* () {
        for (let attempt = 0; attempt < 150; attempt++) {
          const active = yield* Effect.promise(() =>
            pool.query<{ pid: number }>(
              `SELECT pid FROM pg_stat_activity WHERE application_name='native-lifecycle-probe'
             AND state='active' AND wait_event='PgSleep' AND query='SELECT pg_sleep(60)'`
            )
          )
          if (active.rows.length === 1) {
            return active.rows[0]!.pid
          }
          yield* Effect.sleep("10 millis")
        }
        return yield* Effect.die("Interrupted probe did not enter PostgreSQL sleep")
      })
      const [result, sleepingPid] = yield* Effect.all(
        [request, path === "/interruption" ? observeSleep : Effect.undefined],
        { concurrency: 2 }
      )
      expect(result).toBe(path === "/success" ? "closed-success" : "closed-failure")
      const ended = performance.now()
      const remaining = yield* Effect.promise(() =>
        pool.query<{ pid: number; active_sleep: boolean }>(
          `SELECT pid, state = 'active' AND wait_event = 'PgSleep' AS active_sleep
           FROM pg_stat_activity WHERE application_name='native-lifecycle-probe'`
        )
      )
      if (remaining.rows.length > 0) {
        // Failure diagnostics only: keep the first observation as the assertion.
        const pids = remaining.rows.map((row) => row.pid)
        const endedWithinBudget = yield* Effect.promise(async () => {
          while (performance.now() - ended < 3000) {
            await Bun.sleep(50)
            const alive = await pool.query(
              "SELECT 1 FROM pg_stat_activity WHERE pid = ANY($1::int[]) AND application_name='native-lifecycle-probe'",
              [pids]
            )
            if (alive.rows.length === 0) {
              return true
            }
          }
          return false
        })
        console.error("PG scope close diagnostic", {
          path,
          sessions: pids.length,
          activeSleep: remaining.rows.some((row) => row.active_sleep),
          endedWithinBudget,
          observedMillis: Math.round(performance.now() - ended)
        })
      }
      expect(remaining.rows.length, `PG sessions still present after ${path}`).toBe(0)
      if (sleepingPid !== undefined) {
        const closed = yield* Effect.promise(() =>
          pool.query("SELECT 1 FROM pg_stat_activity WHERE pid=$1", [sleepingPid])
        )
        expect(closed.rows).toHaveLength(0)
      }
    }
  }),
  { timeout: 15000 }
)
api.test(
  "keeps successful durable wake passes running beyond the retry budget",
  Effect.gen(function* () {
    const base = (yield* stack).lifecycleUrl
    if (!base) {
      return yield* Effect.die("Native lifecycle URL missing")
    }
    const address = base.replace("localhost", "127.0.0.1")
    yield* HttpClient.get(address + "/wake/start")
    const final = yield* HttpClient.get(address + "/wake/passes").pipe(
      Effect.flatMap((response) => response.text),
      Effect.filterOrFail(
        (text) => text === "12",
        () => "bounded wake passes pending"
      ),
      Effect.retry({ times: 40, schedule: Schedule.spaced("100 millis") })
    )
    expect(final).toBe("12")
  }),
  { timeout: 15000 }
)
api.test(
  "cancels failed native wake work without exporting its internal Cause",
  Effect.gen(function* () {
    const base = (yield* stack).lifecycleUrl
    if (!base) {
      return yield* Effect.die("Native lifecycle URL missing")
    }
    const address = base.replace("localhost", "127.0.0.1")
    yield* HttpClient.get(address + "/failure/start")
    const read = HttpClient.get(address + "/failure/attempts").pipe(
      Effect.flatMap((response) => response.text)
    )
    yield* read.pipe(
      Effect.filterOrFail(
        (value) => value === "1",
        () => "failure callback pending"
      ),
      Effect.retry({ times: 20, schedule: Schedule.spaced("50 millis") })
    )
    yield* HttpClient.get(address + "/failure/cancel")
    yield* Effect.sleep("1200 millis")
    expect(yield* read).toBe("1")
  }),
  { timeout: 10000 }
)

api.afterAll(
  api.destroy(Stack).pipe(
    Effect.andThen(
      Effect.promise(async () => {
        const active = await pool.query(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()"
        )
        expect(active.rows[0].n).toBe(0)
      })
    )
  )
)
queueMicrotask(() => afterAll(() => pool.end()))
