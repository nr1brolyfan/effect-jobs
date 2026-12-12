import { createHistogram, type RecordableHistogram } from "node:perf_hooks"
import { parseArgs } from "node:util"

export type Options = ReturnType<typeof parseOptions>

export const parseOptions = (args: string[]) => {
  const values = parseArgs({
    args,
    options: {
      run: { type: "boolean", default: false },
      smoke: { type: "boolean", default: false },
      duration: { type: "string" },
      rate: { type: "string" },
      history: { type: "string" },
      workers: { type: "string" },
      image: { type: "string", default: "postgres:16.15-alpine" }
    }
  }).values

  const integer = (
    key: "duration" | "rate" | "history" | "workers",
    fallback: number,
    min: number,
    max: number
  ) => {
    const text = values[key] ?? String(fallback)
    const number = Number(text)

    if (!/^\d+$/.test(text) || !Number.isSafeInteger(number) || number < min || number > max) {
      throw new Error(`Invalid --${key}: expected integer ${min}–${max}`)
    }

    return number
  }

  if (!/^postgres:(\d+\.)+\d+(-alpine)?$/.test(values.image)) {
    throw new Error("Use an explicitly versioned official postgres image")
  }

  const options = {
    run: values.run,
    smoke: values.smoke,
    image: values.image,
    durationSeconds: integer("duration", values.smoke ? 12 : 1800, 5, 7200),
    rate: integer("rate", values.smoke ? 10 : 100, 1, 1000),
    history: integer("history", values.smoke ? 100 : 10000, 0, 500000),
    workers: integer("workers", 3, 1, 8),
    producers: 4,
    queues: 2,
    kindsPerQueue: 2,
    concurrency: 4,
    payloadBytes: 1024,
    handlerMillis: 10,
    poolSize: 32,
    sampleMillis: values.smoke ? 1000 : 5000,
    churnEvery: 10,
    churnRetentionSeconds: values.smoke ? 2 : 30,
    drainSeconds: values.smoke ? 10 : 60
  }

  if (options.rate * options.durationSeconds + options.history > 1000000) {
    throw new Error("Run exceeds the 1,000,000-job budget")
  }

  return options
}

export class Measurements {
  readonly counters: Record<string, number> = {}
  readonly histograms = new Map<string, RecordableHistogram>()
  count(key: string, amount = 1) {
    this.counters[key] = (this.counters[key] ?? 0) + amount
  }
  record(key: string, millis: number) {
    let histogram = this.histograms.get(key)

    if (!histogram) {
      histogram = createHistogram({ lowest: 1, highest: 3600000000, figures: 3 })
      this.histograms.set(key, histogram)
    }

    histogram.record(Math.max(1, Math.min(3600000000, Math.round(millis * 1000))))
  }
  snapshot() {
    return {
      counters: { ...this.counters },
      latencyMillis: Object.fromEntries(
        [...this.histograms].map(
          (entry) =>
            [
              entry[0],
              {
                count: entry[1].count,
                p50: entry[1].percentile(50) / 1000,
                p95: entry[1].percentile(95) / 1000,
                p99: entry[1].percentile(99) / 1000,
                max: entry[1].max / 1000
              }
            ] as const
        )
      )
    }
  }
}

export const nextArrival = (
  now: number,
  start: number,
  lane: number,
  lanes: number,
  rate: number,
  previous: number
) => {
  const interval = (1000 * lanes) / rate
  const first = start + (1000 * lane) / rate
  const slot = Math.max(previous + 1, Math.floor((now - first) / interval))

  return { slot, due: first + slot * interval, missed: slot - previous - 1 }
}

interface Sample {
  readonly elapsedMillis: number
  readonly counters: Readonly<Record<string, number>>
}

export const rates = (before: Sample, after: Sample) => {
  const seconds = (after.elapsedMillis - before.elapsedMillis) / 1000
  const difference = (name: string) => (after.counters[name] ?? 0) - (before.counters[name] ?? 0)

  return {
    seconds,
    insertedPerSecond: difference("enqueue.Inserted") / seconds,
    confirmedCompletedPerSecond: difference("completed.Applied") / seconds,
    missedArrivalSlots: difference("producer.missedSlots")
  }
}

export const healthChecks = (entry: {
  counters: Record<string, number>
  durable: Array<{ state: string; count: number }>
  history: number
  orphanPayloads: number
  options: Pick<Options, "history" | "durationSeconds" | "churnRetentionSeconds">
}) => {
  const inserted = entry.counters["enqueue.Inserted"] ?? 0
  const deleted = entry.counters["cleanup.rows"] ?? 0
  const retained = entry.durable.reduce((sum, row) => sum + row.count, 0)

  return {
    allOfferedInserted: inserted === (entry.counters["producer.offered"] ?? 0) && inserted > 0,
    allInsertedCompleted: (entry.counters["completed.Applied"] ?? 0) === inserted,
    onlyCompletedRemain: entry.durable.every((row) => row.state === "Completed"),
    historyPreserved: entry.history === entry.options.history,
    accounting: retained + deleted === entry.options.history + inserted,
    noOrphanPayloads: entry.orphanPayloads === 0,
    cleanupExercised: entry.options.durationSeconds <= entry.options.churnRetentionSeconds + 2 || deleted > 0,
    noOperationFailures: !Object.entries(entry.counters).some(
      (entry) => /\.(Failure|Unknown|Backoff)$/.test(entry[0]) && entry[1] > 0
    )
  }
}
