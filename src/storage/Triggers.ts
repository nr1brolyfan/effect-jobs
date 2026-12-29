import { Effect, Equal } from "effect"
import { Invalid, NotFound } from "../core/Errors.js"
import * as Schedule from "../core/Schedule.js"
import type * as Store from "../core/Store.js"
import * as Queries from "./Queries.js"
import * as Records from "./Records.js"

export const control = Effect.fnUntraced(function* (
  storage: Records.Storage,
  id: string,
  action: "pause" | "resume" | "remove" | "nextRun"
) {
  const q = storage.queries
  const current = yield* q.trigger(id)

  if (!current) {
    return yield* new NotFound()
  }

  if (action === "remove") {
    yield* q.deleteTrigger(id)

    return null
  }

  if (action === "nextRun") {
    return current.paused ? null : current.due
  }

  const paused = action === "pause"

  if (!(yield* q.saveTrigger({ ...current, paused }, false))) {
    return yield* Queries.writeError()
  }

  if (!paused && current.due !== null) {
    yield* storage.client.wake(current.due)
  }

  return paused ? null : current.due
})

export const make = (
  storage: Records.Storage,
  cancel: (entry: Queries.Entry) => Queries.Query<void>
): Pick<Store.Service, "trigger" | "upsertTrigger" | "tick"> => {
  const { client, queries: q } = storage

  const save = Effect.fnUntraced(function* (record: Schedule.Record, insert = false) {
    const written = yield* q.saveTrigger(record, insert)

    if (written && record.due !== null && !record.paused) {
      yield* client.wake(record.due)
    }

    return written
  })

  const configure = Effect.fnUntraced(function* (definition: Schedule.Definition, replace: boolean) {
    const now = yield* q.now
    const current = yield* q.trigger(definition.id)

    if (current) {
      // Reinstalling a static schedule must preserve its persisted cursor, jitter and pause.
      if (Equal.equals(current.definition, definition)) {
        return
      }

      if (!replace) {
        return yield* new Invalid({ field: "trigger.id" })
      }
    }

    const from = definition.startsAt === null ? now : definition.startsAt - 1
    const initial = yield* Schedule.advance(definition, from, 0, true)
    const saved = yield* save({ ...initial, paused: current?.paused ?? false }, !current)

    if (!saved) {
      const concurrent = yield* q.trigger(definition.id)

      if (!concurrent || !Equal.equals(concurrent.definition, definition)) {
        return yield* new Invalid({ field: "trigger.id" })
      }
    }
  })

  const process = Effect.fnUntraced(function* (jobs: Queries.Jobs, limit: number) {
    const now = yield* q.now
    const due = yield* q.dueTriggers(jobs, now, limit)
    let remaining = limit
    let count = 0

    for (const first of due) {
      let record = first
      const { definition } = record

      while (remaining > 0) {
        const next = yield* Schedule.due(record, now).pipe(Effect.mapError(Queries.corrupt))

        if (!next) {
          break
        }

        remaining--
        let skip = next.skip

        if (!skip && (definition.overlap === "skip" || definition.overlap === "replace")) {
          const previous = yield* q.find({
            triggerId: definition.id,
            unfinished: true,
            lock: "update",
            limit: 1
          })

          if (definition.overlap === "skip") {
            skip = previous.length > 0
          } else if (previous[0]) {
            yield* cancel(previous[0])
          }
        }

        if (!skip) {
          const job = { ...definition.job, availableAt: now, key: `${definition.id}:${next.occurrence}` }
          const serial = definition.overlap === "queue" || definition.overlap === "replace"

          yield* Records.insert(storage, job, now, { trigger: { id: definition.id, serial } }).pipe(
            Effect.catchTags({ Conflict: () => Effect.fail(Queries.corrupt()) })
          )

          count++
        }

        record = yield* Schedule.advance(definition, next.occurrence, record.count + (skip ? 0 : 1)).pipe(
          Effect.mapError(Queries.corrupt)
        )
      }

      yield* save(record)
    }

    return count
  })

  return {
    upsertTrigger: (definition, replace) => client.standalone(configure(definition, replace)),
    trigger: (id, action) => client.standalone(control(storage, id, action)),
    tick: (jobs, limit) => client.standalone(process(jobs, limit))
  }
}
