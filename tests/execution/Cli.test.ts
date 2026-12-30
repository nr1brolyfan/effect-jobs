import { expect, it } from "@effect/vitest"
import { pipe } from "effect"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Command from "effect/cli/Command"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as Stdio from "effect/Stdio"
import * as Str from "effect/String"
import * as TestConsole from "effect/testing/TestConsole"
import * as TestTerminal from "effect/testing/TestTerminal"
import * as Cli from "../../src/Cli.js"
import { Job, Jobs, Trigger } from "../../src/index.js"
import * as TestJobs from "../../src/TestJobs.js"

const Dispatch = Job.make("Dispatch", { input: Schema.String, error: Schema.String })

const services = Layer.mergeAll(
  Jobs.Admin.layer,
  Jobs.client(Dispatch),
  Jobs.worker(Dispatch.handle(() => Effect.fail("PRIVATE failure"))),
  FileSystem.layerNoop({}),
  Path.layer,
  Stdio.layerTest({}),
  TestConsole.layer,
  TestTerminal.layer(),
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() => Effect.die("unused"))
  )
).pipe(Layer.provide(TestJobs.layer))

const config = { version: "1", renderErrors: false }
const actor = "operator:42"
const invoke = Command.runWith(Cli.make(Effect.map(Jobs.Admin, (admin) => ({ admin, actor }))), config)
const audit = (key: string) => ["--key", key, "--reason", "ticket:17"]
const change = (key: string, revision: number) => [...audit(key), "--revision", String(revision)]

const json = Schema.fromJsonString(Schema.Unknown)
const stringify = Schema.encodeEffect(json)

const output = Effect.flatMap(TestConsole.logLines, (lines) =>
  pipe(
    lines,
    Array.map((line) => String(line)),
    Array.filter((line) => !Str.startsWith(line, "USAGE")),
    Effect.forEach((line) => Schema.decodeEffect(json)(line))
  )
)

it.effect("rechecks namespace authority for reads and replays and rejects actor overrides", () =>
  Effect.gen(function* () {
    const granted = yield* Ref.make(true)

    const authorize = Effect.flatMap(Ref.get(granted), (allowed) =>
      Boolean.match(allowed, {
        onTrue: () => Effect.map(Jobs.Admin, (admin) => ({ admin, actor })),
        onFalse: () => Effect.fail("denied")
      })
    )

    const run = Command.runWith(Cli.make(authorize), config)
    const args = ["queue", "pause", "mail", ...audit("hold")]
    yield* Effect.flip(run([...args, "--actor", "other"]))
    const admin = yield* Jobs.Admin
    expect(yield* admin.receipt("hold")).toBeUndefined()
    yield* run(args)
    expect((yield* admin.receipt("hold"))?.request.actor).toBe(actor)
    yield* Ref.set(granted, false)
    expect(yield* Effect.flip(run(args))).toBe("denied")
    expect(yield* Effect.flip(run(["history"]))).toBe("denied")
    expect(yield* output).toEqual([{ key: "hold", outcome: "Applied" }])
  }).pipe(Effect.provide(services))
)

it.effect("reports missing contracts and resumes a bounded diagnostics scan", () =>
  Effect.gen(function* () {
    const read = Command.runWith(
      Cli.make(Effect.map(Jobs.Admin, (admin) => ({ admin, actor, supported: [] }))),
      config
    )

    yield* Jobs.transaction(Dispatch.submit("PRIVATE"))
    yield* Jobs.transaction(Dispatch.submit("PRIVATE", { delay: "1 hour" }))
    yield* read(["diagnostics", "--queue", "default", "--limit", "1"])
    yield* read(["diagnostics", "--after", "1"])
    const lines = yield* output

    expect(lines).toMatchObject([
      { inspected: 1, next: 1, missing: [{ name: "Dispatch", version: 1 }], due: 1 },
      { inspected: 1, next: null, unsupported: 1, due: 0 }
    ])

    expect(yield* stringify(lines)).not.toContain("PRIVATE")
  }).pipe(Effect.provide(services))
)

it.effect("fences changes, replays the original status and limits JSON projections", () =>
  Effect.gen(function* () {
    const submit = Dispatch.submit("PRIVATE", { metadata: { credential: "SECRET" } })
    const run = yield* Jobs.transaction(submit)
    yield* Jobs.transaction(submit)
    const pause = ["pause", run.id, ...change("hold", 1)]
    yield* invoke(["status", run.id])
    yield* invoke(["runs", "--status", "Queued", "--limit", "1"])
    yield* invoke(pause)

    expect(yield* Effect.flip(invoke(["cancel", run.id, ...change("old", 1)]))).toMatchObject({
      reason: "revision"
    })

    yield* invoke(["receipt", "--key", "old"])
    yield* invoke(["reschedule", run.id, "--delay", "0", ...change("now", 2)])
    yield* invoke(["resume", run.id, ...change("continue", 3)])
    yield* invoke(pause)
    yield* invoke(["events", run.id, "--after", "1", "--limit", "1"])
    yield* invoke(["history", "--target", run.id, "--limit", "2"])
    yield* invoke(["cancel", run.id, ...change("stop", 4)])

    const lines = yield* output

    expect(lines).toMatchObject([
      { id: run.id, _tag: "Queued" },
      [{ id: run.id }],
      { _tag: "Paused", revision: 2 },
      { outcome: "RevisionConflict" },
      { _tag: "Paused", revision: 3 },
      { _tag: "Queued" },
      lines[2],
      [{ action: "Paused", cursor: 2 }],
      [{ key: "hold" }, { key: "old" }],
      { _tag: "Cancelled" }
    ])

    expect(yield* stringify(lines)).not.toMatch(/PRIVATE|SECRET|operator:42|ticket:17/)
  }).pipe(Effect.provide(services))
)

it.effect("requires bounded reads, a revision, an audit key and exactly one schedule", () =>
  Effect.gen(function* () {
    const run = yield* Jobs.transaction(Dispatch.submit("PRIVATE"))
    const args = ["reschedule", run.id, ...change("move", 1)]
    yield* Effect.flip(invoke(["runs", "--limit", "101"]))
    yield* Effect.flip(invoke(["history", "--limit", "0"]))
    yield* Effect.flip(invoke(["pause", run.id, ...audit("missing")]))
    yield* Effect.flip(invoke(["queue", "pause", "mail", "--reason", "test"]))
    yield* Effect.flip(invoke(args))
    yield* Effect.flip(invoke([...args, "--delay", "1", "--at", "1"]))
    expect(yield* output).toEqual([])
    yield* invoke(["receipt", "--key", "move"])
    yield* invoke([...args, "--at", "1"])
    expect(yield* output).toMatchObject([null, { revision: 2, availableAt: 1 }])
  }).pipe(Effect.provide(services))
)

it.effect("retries a failed run once across duplicate requests", () =>
  Effect.gen(function* () {
    const run = yield* Jobs.transaction(Dispatch.submit("PRIVATE"))
    yield* Jobs.drain()
    const status = yield* run.status
    const retry = ["retry", run.id, ...change("retry", status.revision)]
    yield* invoke(retry)
    yield* invoke(retry)
    const lines = yield* output
    expect(lines).toMatchObject([{ previousId: run.id }, lines[0]])
    expect(yield* stringify(lines)).not.toContain("PRIVATE")
  }).pipe(Effect.provide(services))
)

it.effect("controls queues and triggers independently", () =>
  Effect.gen(function* () {
    const trigger = yield* Trigger.upsert({
      id: "hourly",
      every: "1 hour",
      job: Dispatch,
      input: "PRIVATE"
    })

    yield* invoke(["queue", "pause", "mail", ...audit("hold")])
    yield* invoke(["queue", "status", "mail"])
    yield* invoke(["trigger", "pause", trigger.id, ...audit("suspend")])
    expect(yield* trigger.nextRun).toBeNull()
    yield* invoke(["trigger", "resume", trigger.id, ...audit("restore")])
    expect(yield* trigger.nextRun).toBeGreaterThan(0)
    yield* invoke(["trigger", "remove", trigger.id, ...audit("remove")])
    yield* invoke(["queue", "resume", "mail", ...audit("release")])
    yield* invoke(["queue", "status", "mail"])
    const lines = yield* output
    expect(lines[1]).toEqual({ name: "mail", paused: true })
    expect(Array.last(lines)).toEqual(Option.some({ name: "mail", paused: false }))
    expect(yield* stringify(lines)).not.toContain("PRIVATE")
  }).pipe(Effect.provide(services))
)
