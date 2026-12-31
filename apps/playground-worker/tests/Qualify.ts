import { type Command, Snapshot } from "@effect-jobs/playground-contracts/Dashboard"
import { BunRuntime } from "@effect/platform-bun"
import { Jobs, Run } from "effect-jobs"
import * as Array from "effect/Array"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as String from "effect/String"
import { assert } from "vitest"
import { open } from "../hosting/Database.ts"
import { preview } from "../hosting/Preview.ts"
import { secureRandom } from "../hosting/Uuid.ts"
import * as Dashboard from "../src/Dashboard.ts"
import { migrate } from "../src/persistence/Setup.ts"

const origin = "http://localhost:8787"
const body = (response: Response) => Effect.promise(() => response.text())
const snapshot = Schema.decodeUnknownEffect(Schema.fromJsonString(Snapshot))
const evidence = Schema.decodeUnknownEffect(Schema.fromJsonString(Jobs.Receipt))
const runId = Schema.decodeUnknownEffect(Schema.fromJsonString(Run.Id))

const qualify = Effect.gen(function* () {
  const random = yield* secureRandom
  const publicOnly = yield* preview(origin, false)
  assert.strictEqual((yield* publicOnly(new Request(`${origin}/jobs`))).status, 404)
  const route = yield* preview(origin, true)
  const get = (path: string, cookie = "") => route(new Request(origin + path, { headers: { cookie } }))

  const post = (path: string, input: unknown, cookie = "", csrf = "", source = origin) =>
    Effect.gen(function* () {
      return yield* route(
        new Request(origin + path, {
          method: "POST",
          headers: { origin: source, cookie, "X-CSRF": csrf, "Content-Type": "application/json" },
          body: yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(input)
        })
      )
    })

  assert.strictEqual((yield* get("/api/jobs")).status, 401)
  assert.strictEqual((yield* post("/api/jobs/session", null, "", "", "http://127.0.0.1:8787")).status, 403)
  assert.strictEqual((yield* post("/api/demo", {})).status, 404)
  const demo = yield* snapshot(yield* body(yield* get("/api/demo")))
  assert.strictEqual(demo.sandbox, null)
  assert.ok(demo.runs.length >= 3)

  const issue = Effect.gen(function* () {
    const response = yield* post("/api/jobs/session", null)
    assert.strictEqual(response.status, 204)
    const cookies = response.headers.getSetCookie()
    assert.strictEqual(cookies.length, 2)
    const [session, token] = cookies
    assert.ok(session && token)
    assert.match(session, /HttpOnly/)

    const cookie = Array.join(
      Array.map(cookies, (value) => String.split(value, ";")[0]),
      "; "
    )

    const csrf = String.split(String.split(token, ";")[0], "=")[1]
    assert.ok(csrf)

    const read = (id?: string) =>
      get(
        "/api/jobs" +
          Option.match(Option.fromNullishOr(id || undefined), {
            onSome: (value) => `?id=${value}`,
            onNone: () => ""
          }),
        cookie
      ).pipe(Effect.flatMap(body), Effect.flatMap(snapshot))

    const { sandbox } = yield* read()
    assert.ok(sandbox)

    const send = (action: string, input: unknown) => post(`/api/jobs/${action}`, input, cookie, csrf)

    return {
      cookie,
      sandbox,
      read,
      send
    }
  })

  const a = yield* issue
  const b = yield* issue
  assert.notStrictEqual(a.sandbox, b.sandbox)
  const launch = { sandbox: a.sandbox, scenario: "Scheduled", key: yield* random.uuidV4() } as const
  assert.strictEqual((yield* post("/api/jobs/launch", launch, a.cookie)).status, 403)
  assert.strictEqual((yield* b.send("launch", launch)).status, 403)
  assert.strictEqual((yield* a.send("launch", { ...launch, actor: "untrusted" })).status, 400)
  const id = yield* runId(yield* body(yield* a.send("launch", launch)))
  assert.strictEqual(yield* runId(yield* body(yield* a.send("launch", launch))), id)
  assert.strictEqual(yield* runId(yield* body(yield* a.send("launched", launch))), id)
  assert.strictEqual((yield* a.send("launch", { ...launch, scenario: "Charge" })).status, 409)
  assert.strictEqual((yield* b.read(id)).detail, null)
  const before = yield* a.read(id)
  const run = Option.getOrUndefined(Array.findFirst(before.runs, (row) => row.id === id))
  assert.ok(run)
  assert.strictEqual(run._tag, "Scheduled")

  const pause: Command = {
    sandbox: a.sandbox,
    target: id,
    key: yield* random.uuidV4(),
    action: "Pause",
    reason: "Investigate",
    revision: run.revision
  }

  const change = (command: Command) =>
    a.send("operator", command).pipe(Effect.flatMap(body), Effect.flatMap(evidence))

  assert.strictEqual((yield* a.send("receipt", pause)).status, 202)
  const paused = yield* change(pause)
  assert.ok(paused.result)
  assert.strictEqual(paused.result._tag, "Paused")
  assert.strictEqual((yield* b.send("receipt", pause)).status, 403)
  assert.strictEqual((yield* b.send("receipt", { ...pause, sandbox: b.sandbox })).status, 202)
  assert.strictEqual((yield* a.send("operator", { ...pause, reason: "Duplicate" })).status, 409)
  assert.strictEqual((yield* a.send("receipt", { ...pause, reason: "Duplicate" })).status, 409)
  assert.strictEqual((yield* change({ ...pause, key: yield* random.uuidV4() })).outcome, "RevisionConflict")

  const resumed = yield* change({
    ...pause,
    key: yield* random.uuidV4(),
    action: "Resume",
    revision: paused.result.revision,
    reason: "Release"
  })

  assert.ok(resumed.result)

  const cancelled = yield* change({
    ...pause,
    key: yield* random.uuidV4(),
    action: "Cancel",
    revision: resumed.result.revision,
    reason: "Duplicate"
  })

  assert.ok(cancelled.result)
  assert.strictEqual(cancelled.result._tag, "Cancelled")

  const retry: Command = {
    ...pause,
    key: yield* random.uuidV4(),
    action: "Retry",
    revision: cancelled.result.revision,
    reason: "Provider recovered"
  }

  const successor = yield* change(retry)
  assert.strictEqual(successor.result?.previousId, id)
  assert.deepEqual(yield* change(retry), successor)
  assert.deepEqual(yield* evidence(yield* body(yield* a.send("receipt", pause))), paused)
  const after = yield* a.read(id)
  assert.ok(after.detail)
  assert.strictEqual(after.detail.history.length, 5)
  assert.strictEqual(Option.getOrUndefined(Array.last(after.detail.events))?.state, "Cancelled")
  assert.strictEqual(Array.filter(after.runs, (row) => row.previousId === id).length, 1)

  const rescheduled = yield* runId(
    yield* body(yield* a.send("launch", { ...launch, key: yield* random.uuidV4() }))
  )

  const now = yield* change({
    ...pause,
    key: yield* random.uuidV4(),
    target: rescheduled,
    action: "Reschedule",
    reason: "Run now"
  })

  assert.strictEqual(now.result?._tag, "Queued")
  assert.strictEqual(now.request.delay, 0)
  assert.strictEqual((yield* b.read(rescheduled)).detail, null)

  const database = yield* open(yield* Effect.scope, yield* random.uuidV4())
  yield* database.db.transaction(migrate)

  const rollback = Jobs.transaction(
    Dashboard.launch(database.db, launch).pipe(Effect.andThen(Effect.fail("abort")))
  )

  assert.strictEqual(yield* Effect.flip(rollback.pipe(Effect.provide(database.context))), "abort")
  assert.strictEqual(yield* Dashboard.launched(database.db, launch), undefined)
  assert.strictEqual((yield* Dashboard.read("private").pipe(Effect.provide(database.context))).runs.length, 3)
})

BunRuntime.runMain(Effect.scoped(qualify).pipe(Effect.timeout("20 seconds")))
