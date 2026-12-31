import { assert, expect } from "@effect/vitest"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Match from "effect/Match"
import * as Schema from "effect/Schema"
import * as Model from "../../../src/core/Model.ts"
import { events, runs } from "../../../src/drizzle/PostgresTables.ts"
import { Jobs } from "../../../src/index.ts"
import {
  cancellations,
  type Database,
  keys,
  ledger,
  probes,
  requests,
  retries,
  slots,
  submissions
} from "./Scenario.ts"

export const verify = Effect.fnUntraced(function* (
  db: Database,
  lost: ReadonlyArray<typeof runs.$inferSelect>,
  workers: ReadonlyArray<string>
) {
  // Read committed evidence independently of worker reports after all processes exit.
  const receipts = yield* db.select().from(submissions)
  const rows = yield* db.select().from(runs)
  const history = yield* db.select().from(events).orderBy(events.cursor)
  const calls = yield* db.select().from(requests).orderBy(requests.attempt)
  const delivered = yield* db.select().from(ledger).orderBy(ledger.key)
  const succeeded = keys.length - cancellations.length
  const claims = succeeded + retries.length + lost.length

  expect(receipts).toHaveLength(keys.length * slots.length)
  expect(rows).toHaveLength(keys.length)
  expect(history).toHaveLength(keys.length + cancellations.length + claims * 2)
  expect(calls).toHaveLength(succeeded + lost.length)
  expect(delivered).toHaveLength(succeeded)

  yield* Effect.forEach(keys, (key) =>
    Effect.gen(function* () {
      const [row] = Array.filter(rows, (item) => item.key === `s:${key}`)
      assert.isDefined(row, key)
      const submitted = Array.filter(receipts, (receipt) => receipt.key === key)
      const producers = Boolean.match(probes.includes(key), { onTrue: () => slots, onFalse: () => workers })
      expect(submitted, key).toHaveLength(slots.length)

      expect(
        Array.map(submitted, (receipt) => receipt.worker),
        key
      ).toEqual(expect.arrayContaining([...producers]))

      expect(
        Array.every(submitted, (receipt) => receipt.run === row.id),
        key
      ).toBe(true)

      expect(
        Array.filter(submitted, (receipt) => receipt.outcome === "Inserted"),
        key
      ).toHaveLength(1)

      expect(
        Array.filter(submitted, (receipt) => receipt.outcome === "Existing"),
        key
      ).toHaveLength(slots.length - 1)

      const cancelled = cancellations.includes(key)
      const retry = retries.includes(key)
      const [crash] = Array.filter(lost, (item) => item.id === row.id)
      const recovered = crash !== undefined
      const attempt = Number(!cancelled) + Number(retry) + Number(recovered)
      const state = Boolean.match(cancelled, { onTrue: () => "Cancelled", onFalse: () => "Succeeded" })
      const details = yield* Schema.decodeEffect(Schema.fromJsonString(Model.Details))(row.details)
      expect(row, key).toMatchObject({ state, leaseUntil: null, owner: null, generation: attempt })

      expect(details, key).toMatchObject({
        attempt,
        retries: Number(retry),
        recoveries: Number(recovered),
        worker: null,
        failure: null
      })

      const records = Array.filter(history, (event) => event.id === row.id)

      const decoded = yield* Effect.forEach(records, (event) =>
        Schema.decodeEffect(Schema.fromJsonString(Model.Event))(event.body)
      )

      expect(records, key).toHaveLength(row.revision)

      Array.forEach(decoded, (event, i) => {
        expect(records[i]?.cursor).toBe(i + 1)
        expect(event).toMatchObject({ id: row.id, cursor: i + 1 })
      })

      const expected = Match.value({ cancelled, retry, crash }).pipe(
        Match.when({ cancelled: true }, () => ({ actions: ["Submitted", "Cancelled"], requests: [] })),
        Match.when({ retry: true }, () => {
          expect(decoded[2]).toMatchObject({ retry: "Transient", state: "Retrying" })

          return { actions: ["Submitted", "Claimed", "Settled", "Claimed", "Settled"], requests: [2] }
        }),
        Match.when({ crash: Match.defined }, ({ crash }) => {
          assert.isNotNull(crash.leaseUntil)
          expect(decoded[2]?.at).toBeGreaterThanOrEqual(crash.leaseUntil)

          return { actions: ["Submitted", "Claimed", "Recovered", "Claimed", "Settled"], requests: [1, 2] }
        }),
        Match.orElse(() => ({ actions: ["Submitted", "Claimed", "Settled"], requests: [1] }))
      )

      expect(
        Array.map(decoded, (event) => event.action),
        key
      ).toEqual(expected.actions)

      expect(decoded[row.revision - 1]).toMatchObject({ attempt, state })

      const deliveries = Array.filter(calls, (item) => item.key === key)

      expect(
        Array.map(deliveries, (item) => item.attempt),
        key
      ).toEqual(expected.requests)

      expect(
        Array.every(deliveries, (item) => item.run === row.id),
        key
      ).toBe(true)

      expect(
        Array.filter(delivered, (item) => item.key === key),
        key
      ).toHaveLength(Number(!cancelled))
    })
  )

  const admin = yield* Jobs.Admin
  expect(yield* admin.cleanup({ limit: 500 })).toMatchObject({ removed: succeeded, next: null })
  const retained = Array.filter(rows, (row) => row.state === "Cancelled")
  const retainedIds = new Set(Array.map(retained, (row) => row.id))
  const remaining = yield* db.select().from(runs)
  const remainingEvents = yield* db.select().from(events)
  expect(new Set(remaining)).toEqual(new Set(retained))

  expect(new Set(remainingEvents)).toEqual(
    new Set(Array.filter(history, (event) => retainedIds.has(event.id)))
  )

  expect(yield* db.select().from(ledger).orderBy(ledger.key)).toEqual(delivered)

  yield* Console.log("Verified PostgreSQL process stress", {
    submissions: receipts.length,
    runs: rows.length,
    claims,
    retries: retries.length,
    recovered: lost.length,
    cancelled: cancellations.length,
    requests: calls.length,
    delivered: delivered.length,
    removed: succeeded
  })
})
