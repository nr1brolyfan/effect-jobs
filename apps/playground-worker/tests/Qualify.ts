import assert from "node:assert/strict"
import { type Command, Snapshot } from "@effect-jobs/playground-contracts/Dashboard"
import { Effect, Schema } from "effect"
import { Jobs, Run } from "effect-jobs"
import { open } from "../hosting/Database.js"
import { preview } from "../hosting/Preview.js"
import * as Dashboard from "../src/Dashboard.js"
import { migrate } from "../src/persistence/Setup.js"

const origin = "http://localhost:8787"
const body = (response: Response) => Effect.promise(() => response.text())
const snapshot = Schema.decodeUnknownEffect(Schema.fromJsonString(Snapshot))
const evidence = Schema.decodeUnknownEffect(Schema.fromJsonString(Jobs.Receipt))
const runId = Schema.decodeUnknownEffect(Schema.fromJsonString(Run.Id))

const qualify = Effect.gen(function* () {
  const publicOnly = yield* preview(origin, false)
  assert.equal((yield* publicOnly(new Request(`${origin}/jobs`))).status, 404)
  const route = yield* preview(origin, true)
  const get = (path: string, cookie = "") => route(new Request(origin + path, { headers: { cookie } }))

  const post = (path: string, input: unknown, cookie = "", csrf = "", source = origin) =>
    route(
      new Request(origin + path, {
        method: "POST",
        headers: { origin: source, cookie, "X-CSRF": csrf, "Content-Type": "application/json" },
        body: JSON.stringify(input)
      })
    )

  assert.equal((yield* get("/api/jobs")).status, 401)
  assert.equal((yield* post("/api/jobs/session", null, "", "", "http://127.0.0.1:8787")).status, 403)
  assert.equal((yield* post("/api/demo", {})).status, 404)
  const demo = yield* snapshot(yield* body(yield* get("/api/demo")))
  assert.equal(demo.sandbox, null)
  assert.ok(demo.runs.length >= 3)

  const issue = Effect.gen(function* () {
    const response = yield* post("/api/jobs/session", null)
    assert.equal(response.status, 204)
    const cookies = response.headers.getSetCookie()
    assert.equal(cookies.length, 2)
    const [session, token] = cookies
    assert.ok(session && token)
    assert.match(session, /HttpOnly/)
    const cookie = cookies.map((value) => value.split(";")[0]).join("; ")
    const csrf = token.split(";")[0]?.split("=")[1]
    assert.ok(csrf)

    const read = (id?: string) =>
      get("/api/jobs" + (id ? `?id=${id}` : ""), cookie).pipe(Effect.flatMap(body), Effect.flatMap(snapshot))

    const { sandbox } = yield* read()
    assert.ok(sandbox)

    return {
      cookie,
      sandbox,
      read,
      send: (action: string, input: unknown) => post(`/api/jobs/${action}`, input, cookie, csrf)
    }
  })

  const a = yield* issue
  const b = yield* issue
  assert.notEqual(a.sandbox, b.sandbox)
  const launch = { sandbox: a.sandbox, scenario: "Scheduled", key: crypto.randomUUID() } as const
  assert.equal((yield* post("/api/jobs/launch", launch, a.cookie)).status, 403)
  assert.equal((yield* b.send("launch", launch)).status, 403)
  assert.equal((yield* a.send("launch", { ...launch, actor: "untrusted" })).status, 400)
  const id = yield* runId(yield* body(yield* a.send("launch", launch)))
  assert.equal(yield* runId(yield* body(yield* a.send("launch", launch))), id)
  assert.equal(yield* runId(yield* body(yield* a.send("launched", launch))), id)
  assert.equal((yield* a.send("launch", { ...launch, scenario: "Charge" })).status, 409)
  assert.equal((yield* b.read(id)).detail, null)
  const before = yield* a.read(id)
  const run = before.runs.find((row) => row.id === id)
  assert.ok(run)
  assert.equal(run._tag, "Scheduled")

  const pause: Command = {
    sandbox: a.sandbox,
    target: id,
    key: crypto.randomUUID(),
    action: "Pause",
    reason: "Investigate",
    revision: run.revision
  }

  const change = (command: Command) =>
    a.send("operator", command).pipe(Effect.flatMap(body), Effect.flatMap(evidence))

  assert.equal((yield* a.send("receipt", pause)).status, 202)
  const paused = yield* change(pause)
  assert.ok(paused.result)
  assert.equal(paused.result._tag, "Paused")
  assert.equal((yield* b.send("receipt", pause)).status, 403)
  assert.equal((yield* b.send("receipt", { ...pause, sandbox: b.sandbox })).status, 202)
  assert.equal((yield* a.send("operator", { ...pause, reason: "Duplicate" })).status, 409)
  assert.equal((yield* a.send("receipt", { ...pause, reason: "Duplicate" })).status, 409)
  assert.equal((yield* change({ ...pause, key: crypto.randomUUID() })).outcome, "RevisionConflict")

  const resumed = yield* change({
    ...pause,
    key: crypto.randomUUID(),
    action: "Resume",
    revision: paused.result.revision,
    reason: "Release"
  })

  assert.ok(resumed.result)

  const cancelled = yield* change({
    ...pause,
    key: crypto.randomUUID(),
    action: "Cancel",
    revision: resumed.result.revision,
    reason: "Duplicate"
  })

  assert.ok(cancelled.result)
  assert.equal(cancelled.result._tag, "Cancelled")

  const retry: Command = {
    ...pause,
    key: crypto.randomUUID(),
    action: "Retry",
    revision: cancelled.result.revision,
    reason: "Provider recovered"
  }

  const successor = yield* change(retry)
  assert.equal(successor.result?.previousId, id)
  assert.deepEqual(yield* change(retry), successor)
  assert.deepEqual(yield* evidence(yield* body(yield* a.send("receipt", pause))), paused)
  const after = yield* a.read(id)
  assert.equal(after.detail?.history.length, 5)
  assert.equal(after.detail.events.at(-1)?.state, "Cancelled")
  assert.equal(after.runs.filter((row) => row.previousId === id).length, 1)

  const rescheduled = yield* runId(
    yield* body(yield* a.send("launch", { ...launch, key: crypto.randomUUID() }))
  )

  const now = yield* change({
    ...pause,
    key: crypto.randomUUID(),
    target: rescheduled,
    action: "Reschedule",
    reason: "Run now"
  })

  assert.equal(now.result?._tag, "Queued")
  assert.equal(now.request.delay, 0)
  assert.equal((yield* b.read(rescheduled)).detail, null)

  const database = yield* open(yield* Effect.scope, crypto.randomUUID())
  yield* database.db.transaction(migrate)

  const rollback = Jobs.transaction(
    Dashboard.launch(database.db, launch).pipe(Effect.andThen(Effect.fail("abort")))
  )

  assert.equal(yield* Effect.flip(rollback.pipe(Effect.provide(database.context))), "abort")
  assert.equal(yield* Dashboard.launched(database.db, launch), undefined)
  assert.equal((yield* Dashboard.read("private").pipe(Effect.provide(database.context))).runs.length, 3)
})

await Effect.runPromise(Effect.scoped(qualify).pipe(Effect.timeout("20 seconds")))
