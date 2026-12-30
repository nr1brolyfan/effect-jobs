import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Str from "effect/String"
export const initialLimits = { capacity: 3, limit: 8, workers: 1 }
export type Limits = typeof initialLimits

type Phase = "claim" | "run" | "finalize"
export type Packet =
  | { kind: "recover" | "recovered" | "finalize"; text: string }
  | { kind: "claim"; text: string; ordinal: number }
const readyRows = 64
const expiredRows = 24
const tickSeconds = 0.1
export const jobLabel = (id: number) => `J${Str.padStart(String(id), 2, "0")}`

type Job = { id: number; phase: Phase; next: number }
type Worker = { started: number; recovered: number; slots: (Job | null)[]; packets: Packet[] }
type Counts = {
  pending: number
  expired: number
  recovered: number
  claimed: number
  completed: number
  changed: boolean
}
type State = { counts: Counts; workers: Worker[]; tick: number }

const snapshot = ({ counts, workers }: State) => ({
  pending: counts.pending,
  expired: counts.expired,
  recovered: counts.recovered,
  completed: counts.completed,
  active: counts.claimed - counts.completed,
  workers: Array.map(workers, (worker) => ({
    ...worker,
    slots: [...worker.slots],
    packets: [...worker.packets]
  })),
  running: Array.reduce(
    workers,
    0,
    (sum, worker) => sum + Array.filter(worker.slots, (job) => job?.phase === "run").length
  )
})

type SlotEvents = { counts: Counts; packets: Packet[] }

const advanceSlot =
  (tick: number) =>
  (state: SlotEvents, job: Job | null): [SlotEvents, Job | null] =>
    Option.fromNullishOr(job).pipe(
      Option.filter((current) => current.next === tick),
      Option.match({
        onNone: (): [SlotEvents, Job | null] => [state, job],
        onSome: (current): [SlotEvents, Job | null] => {
          const changed = { ...state.counts, changed: true }

          return Match.value(current.phase).pipe(
            Match.when("claim", (): [SlotEvents, Job] => [
              { ...state, counts: changed },
              { ...current, phase: "run", next: tick + 9 + ((current.id * 3) % 4) }
            ]),
            Match.when("run", (): [SlotEvents, Job] => [
              {
                counts: changed,
                packets: [...state.packets, { kind: "finalize", text: jobLabel(current.id) }]
              },
              { ...current, phase: "finalize", next: tick + 1 }
            ]),
            Match.when("finalize", (): [SlotEvents, null] => [
              { ...state, counts: { ...changed, completed: changed.completed + 1 } },
              null
            ]),
            Match.exhaustive
          )
        }
      })
    )

const advanceWorker =
  (tick: number, limit: number) =>
  (counts: Counts, worker: Worker): [Counts, Worker] => {
    return Match.value(tick).pipe(
      Match.when(1, (): [Counts, Worker] => [
        { ...counts, changed: true },
        { ...worker, packets: [{ kind: "recover", text: `≤${limit} leases` }] }
      ]),
      Match.when(2, (): [Counts, Worker] => {
        // These rows become due Queued. The 64 seeded ready rows sort ahead of them.
        const recovered = Math.min(counts.expired, limit)

        return [
          {
            ...counts,
            expired: counts.expired - recovered,
            recovered: counts.recovered + recovered,
            pending: counts.pending + recovered,
            changed: true
          },
          { ...worker, recovered, packets: [{ kind: "recovered", text: `${recovered} recovered` }] }
        ]
      }),
      Match.orElse((): [Counts, Worker] => {
        const packets: Packet[] = []

        const [events, slots] = Array.mapAccum(worker.slots, { counts, packets }, advanceSlot(tick))

        const updated = { ...worker, slots, packets: events.packets }
        const id = counts.claimed + 1
        const started = worker.started + 1
        const job: Job = { id, phase: "claim", next: tick + 1 }

        return Array.findFirstIndex(slots, (slot) => slot === null).pipe(
          Option.filter(() => worker.started < limit && counts.pending > 0),
          Option.flatMap((open) => Array.replace(slots, open, job)),
          Option.match({
            onNone: (): [Counts, Worker] => [events.counts, updated],
            onSome: (claimedSlots): [Counts, Worker] => {
              return [
                { ...events.counts, claimed: id, pending: counts.pending - 1, changed: true },
                {
                  ...updated,
                  started,
                  slots: claimedSlots,
                  packets: [...events.packets, { kind: "claim", text: jobLabel(id), ordinal: started }]
                }
              ]
            }
          })
        )
      })
    )
  }

/** A teaching trace, not a scheduler benchmark. Each retained frame has an event. */
export function drainTrace(limits: Limits) {
  const initial: State = {
    tick: 0,
    counts: {
      pending: readyRows,
      expired: expiredRows,
      recovered: 0,
      claimed: 0,
      completed: 0,
      changed: false
    },
    workers: globalThis.Array.from({ length: limits.workers }, (): Worker => ({
      started: 0,
      recovered: 0,
      slots: globalThis.Array.from({ length: limits.capacity }, () => null),
      packets: []
    }))
  }

  const ticks = Array.unfold<State, State>(initial, (state) => {
    const done =
      state.tick > 0 &&
      Array.every(
        state.workers,
        (worker) =>
          (worker.started === limits.limit || state.counts.pending === 0) &&
          Array.every(worker.slots, (slot) => slot === null)
      )

    return Boolean.match(done, {
      onTrue: () => Option.none(),
      onFalse: () => {
        const tick = state.tick + 1

        const [counts, workers] = Array.mapAccum(
          state.workers,
          { ...state.counts, changed: false },
          advanceWorker(tick, limits.limit)
        )

        const next = { counts, workers, tick }

        return Option.some([next, next] as const)
      }
    })
  })

  const frames: [ReturnType<typeof snapshot>, ...ReturnType<typeof snapshot>[]] = [
    snapshot(initial),
    ...Array.map(
      Array.filter(ticks, (state) => state.counts.changed),
      snapshot
    )
  ]

  const peak = Array.reduce(frames, 0, (max, frame) => Math.max(max, frame.running))
  const durationSeconds = ticks.length * tickSeconds
  const completed = Array.lastNonEmpty(frames).completed

  return { frames, peak, durationSeconds, jobsPerMinute: (completed * 60) / durationSeconds }
}
