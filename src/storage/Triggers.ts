import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as Equal from "effect/Equal"
import * as Match from "effect/Match"
import * as MutableRef from "effect/MutableRef"
import * as Option from "effect/Option"
import * as Order from "effect/Order"
import * as Predicate from "effect/Predicate"
import { Invalid, NotFound } from "../core/Errors.ts"
import * as Schedule from "../core/Schedule.ts"
import type * as Store from "../core/Store.ts"
import * as Queries from "./Queries.ts"
import * as Records from "./Records.ts"

const nextRun = (record: Schedule.Record) =>
  Boolean.match(record.paused, { onTrue: () => null, onFalse: () => record.due })

const wake = (storage: Records.Storage, record: Schedule.Record) =>
  Option.match(Option.fromNullishOr(nextRun(record)), {
    onNone: () => Effect.void,
    onSome: (at) => storage.client.wake(at)
  })

// Clearing a replacement cursor unblocks existing runs and their children,
// even when the schedule itself is paused or has no next occurrence.
const wakeReleased = (storage: Records.Storage, previous: Schedule.Record | undefined) =>
  Effect.flatMap(Queries.now, storage.client.wake).pipe(
    Effect.when(Effect.succeed((previous?.cancelAfter ?? 0) > 0))
  )

export const control = Effect.fnUntraced(function* (
  storage: Records.Storage,
  id: string,
  action: "pause" | "resume" | "remove" | "nextRun"
) {
  const q = storage.queries

  const current = yield* q
    .trigger(id)
    .pipe(Effect.filterOrFail(Predicate.isNotUndefined, () => new NotFound()))

  return yield* Match.value(action).pipe(
    Match.when("remove", () =>
      q.deleteTrigger(id).pipe(Effect.andThen(wakeReleased(storage, current)), Effect.as(null))
    ),
    Match.when("nextRun", () => Effect.succeed(nextRun(current))),
    Match.orElse((change) =>
      Effect.gen(function* () {
        const record = { ...current, paused: change === "pause" }

        yield* q
          .saveTrigger(record, false)
          .pipe(Effect.filterOrFail((written) => written, Queries.writeError))

        yield* wake(storage, record)

        return nextRun(record)
      })
    )
  )
})

interface Budget {
  readonly remaining: number
  readonly cancellations: number
  readonly count: number
}

interface Cursor extends Budget {
  readonly record: Schedule.Record
  readonly done: boolean
}

export const make = (
  storage: Records.Storage,
  cancel: (entry: Queries.Entry) => Queries.Query<void>
): Pick<Store.Service, "trigger" | "installTriggers" | "upsertTrigger" | "tick"> => {
  const { client, queries: q } = storage

  const save = Effect.fnUntraced(function* (record: Schedule.Record, insert: boolean = false) {
    // Only an insert can lose a race to another installation. Updates hold the cursor lock.
    const written = yield* q
      .saveTrigger(record, insert)
      .pipe(Effect.filterOrFail((saved) => insert || saved, Queries.writeError))

    yield* Effect.suspend(() => wake(storage, record)).pipe(Effect.when(Effect.succeed(written)))

    return written
  })

  const configure = Effect.fnUntraced(function* (definition: Schedule.Definition, replace: boolean) {
    const now = yield* Queries.now
    const current = yield* q.trigger(definition.id)
    const invalid = () => new Invalid({ field: "trigger.id" })
    // Reinstalling a static schedule must preserve its persisted cursor, jitter and pause.
    const unchanged = current !== undefined && Equal.equals(current.definition, definition)

    yield* Effect.gen(function* () {
      yield* Effect.succeed(!current || replace).pipe(Effect.filterOrFail((allowed) => allowed, invalid))

      // Removal drops the cursor. Count retained emissions before missed-slot policies can jump past them.
      const initial = yield* Schedule.advance(
        definition,
        current?.lastOccurrence ?? null,
        current?.count ?? (yield* q.retainedCount(definition.id, definition.job)),
        now
      )

      const saved = yield* save({ ...initial, paused: current?.paused ?? false }, !current)

      yield* wakeReleased(storage, current).pipe(Effect.when(Effect.succeed(saved)))

      yield* Effect.suspend(() => q.trigger(definition.id)).pipe(
        Effect.filterOrFail(
          (concurrent) => concurrent !== undefined && Equal.equals(concurrent.definition, definition),
          invalid
        ),
        Effect.when(Effect.succeed(!saved))
      )
    }).pipe(Effect.when(Effect.succeed(!unchanged)))
  })

  // Concurrent workers may declare the same schedules in different orders.
  const install = Effect.fnUntraced(function* (definitions: ReadonlyArray<Schedule.Definition>) {
    yield* Effect.forEach(
      Array.sort(
        definitions,
        Order.mapInput(Order.String, (definition: Schedule.Definition) => definition.id)
      ),
      (definition) => configure(definition, false),
      { discard: true }
    )
  })

  const shouldSkip = Effect.fnUntraced(function* (definition: Schedule.Definition, key: string) {
    // Installation already counted retained runs. Preserve their input and avoid cancelling them.
    const retained = yield* q.find({ job: definition.job, key: `t:${key}`, limit: 1 })

    return yield* Boolean.match(retained.length === 0 && definition.overlap === "skip", {
      onFalse: () => Effect.succeed(retained.length > 0),
      onTrue: () =>
        q
          .find({ triggerId: definition.id, unfinished: true, lock: "update", limit: 1 })
          .pipe(Effect.map(Array.isReadonlyArrayNonEmpty))
    })
  })

  // A previous policy may have left an arbitrary backlog. Continue after locked rows on the next tick.
  const cancelPage = Effect.fnUntraced(function* (cursor: Cursor, occurrence: number) {
    const { record, cancellations } = cursor

    const previous = yield* q.find({
      triggerId: record.definition.id,
      unfinished: true,
      lock: "update",
      after: record.cancelAfter,
      limit: cancellations + 1
    })

    const page = Array.take(previous, cancellations)

    yield* Effect.forEach(
      page,
      (entry) =>
        Boolean.match(entry.row.state === "CancelRequested", {
          onTrue: () => Effect.void,
          onFalse: () => cancel(entry)
        }),
      { discard: true }
    )

    const done = previous.length > page.length

    return {
      ...cursor,
      cancellations: cancellations - page.length,
      done,
      record: Boolean.match(done, {
        onFalse: () => record,
        onTrue: () => ({
          ...record,
          occurrence,
          cancelAfter: Option.getOrUndefined(Array.last(page))?.sequence ?? record.cancelAfter
        })
      })
    }
  })

  const visit = Effect.fnUntraced(function* (
    cursor: Cursor,
    now: number,
    occurrence: number,
    missed: boolean
  ) {
    const { record } = cursor
    const { definition } = record
    const key = `${definition.id}:${occurrence}`
    const skip = missed || (yield* shouldSkip(definition, key))

    const page = yield* Boolean.match(!skip && definition.overlap === "replace", {
      onTrue: () => cancelPage(cursor, occurrence),
      onFalse: () => Effect.succeed(cursor)
    })

    return yield* Boolean.match(page.done, {
      onTrue: () => Effect.succeed(page),
      onFalse: () =>
        Effect.gen(function* () {
          const job = { ...definition.job, availableAt: now, key }
          const serial = definition.overlap === "queue" || definition.overlap === "replace"

          const emitted = yield* Records.insert(storage, job, now, {
            trigger: { id: definition.id, serial }
          }).pipe(
            Effect.catchTags({ Conflict: () => Effect.fail(Queries.corrupt()) }),
            Effect.when(Effect.succeed(!skip))
          )

          const increment = Option.match(emitted, { onNone: () => 0, onSome: () => 1 })

          const advanced = yield* Schedule.advance(definition, occurrence, record.count + increment).pipe(
            Effect.mapError(Queries.corrupt)
          )

          return { ...page, record: advanced, count: page.count + increment }
        })
    })
  })

  const process = Effect.fnUntraced(function* (jobs: Queries.Jobs, limit: number) {
    const now = yield* Queries.now
    const due = yield* q.dueTriggers(jobs, now, limit)
    // A replacement normally sees at most one cancelling owner and one queued successor.
    const initial: Budget = { remaining: limit, cancellations: 2 * limit, count: 0 }

    const result = yield* Effect.reduce(
      due,
      () => initial,
      (budget, record) =>
        Effect.gen(function* () {
          const cursor = MutableRef.make<Cursor>({ ...budget, record, done: false })

          yield* Effect.whileLoop({
            while: () => !MutableRef.get(cursor).done && MutableRef.get(cursor).remaining > 0,
            body: () =>
              Effect.gen(function* () {
                const current = MutableRef.get(cursor)
                const next = yield* Schedule.due(current.record, now).pipe(Effect.mapError(Queries.corrupt))

                return yield* Option.match(Option.fromNullishOr(next), {
                  onNone: () => Effect.succeed({ ...current, done: true }),
                  onSome: (slot) =>
                    visit({ ...current, remaining: current.remaining - 1 }, now, slot.occurrence, slot.skip)
                })
              }),
            step: (next) => {
              MutableRef.set(cursor, next)
            }
          })

          const { record: updated, remaining, cancellations, count } = MutableRef.get(cursor)
          yield* save(updated)

          return { remaining, cancellations, count }
        })
    )

    return result.count
  })

  const installTriggers: Store.Service["installTriggers"] = (definitions) =>
    client.standalone(install(definitions))

  const upsertTrigger: Store.Service["upsertTrigger"] = (definition, replace) =>
    client.standalone(configure(definition, replace))

  const trigger: Store.Service["trigger"] = (id, action) => client.standalone(control(storage, id, action))

  const tick: Store.Service["tick"] = (jobs, limit) => client.standalone(process(jobs, limit))

  return {
    installTriggers,
    upsertTrigger,
    trigger,
    tick
  }
}
