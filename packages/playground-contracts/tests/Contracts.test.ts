import { Effect, Layer, Schema, Stream } from "effect"
import { Jobs } from "effect-jobs"
import * as TestJobs from "effect-jobs/testing"
import { expect, it } from "vitest"
import { Command, matches, Snapshot } from "../src/Dashboard.js"
import { catalog, Charge } from "../src/Jobs.js"

it("keeps the audit actor server-owned and binds evidence to the exact decision", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const admin = yield* Jobs.Admin
      const run = yield* Charge.submit({ order: "sample" })

      const request: Command = {
        sandbox: crypto.randomUUID(),
        target: run.id,
        key: crypto.randomUUID(),
        revision: 1,
        action: "Pause",
        reason: "Investigate"
      }

      const actor = `operator:${request.sandbox}`

      expect(
        Schema.decodeUnknownOption(Command)({ ...request, actor }, { onExcessProperty: "error" })._tag
      ).toBe("None")

      yield* admin.pauseRun(run.id, {
        key: request.key,
        actor,
        reason: request.reason,
        revision: request.revision
      })

      const receipt = yield* admin.receipt(request.key)
      expect(matches(request, receipt!)).toBe(true)
      expect(matches({ ...request, sandbox: crypto.randomUUID() }, receipt!)).toBe(false)
      expect(matches({ ...request, revision: 2 }, receipt!)).toBe(false)
      expect(matches({ ...request, action: "Retry" }, receipt!)).toBe(false)

      const snapshot = yield* Schema.decodeEffect(Snapshot)({
        sandbox: request.sandbox,
        runs: yield* Stream.runCollect(admin.runs()),
        detail: {
          id: run.id,
          events: yield* Stream.runCollect(admin.events(run.id)),
          history: yield* Stream.runCollect(admin.history(run.id))
        }
      })

      expect(snapshot.detail?.events.map((event) => event.state)).toEqual(["Queued", "Paused"])
      expect(JSON.stringify(snapshot)).not.toContain("sample")
    }).pipe(
      Effect.provide(Layer.merge(Jobs.client(catalog), Jobs.Admin.layer).pipe(Layer.provide(TestJobs.layer)))
    )
  ))
