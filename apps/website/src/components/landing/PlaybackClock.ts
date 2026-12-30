import * as Boolean from "effect/Boolean"
import * as MutableRef from "effect/MutableRef"
import * as Number from "effect/Number"
import * as Option from "effect/Option"
import { required } from "../illustrations/Required.js"

export interface Stage {
  readonly label: string
  readonly duration: number
}

export const transactionStages: ReadonlyArray<Stage> = [
  { label: "BEGIN", duration: 2200 },
  { label: "Order", duration: 2200 },
  { label: "Enqueue", duration: 2200 },
  { label: "Commit", duration: 0 }
]
export const workerStages = [
  { label: "Start", duration: 2200 },
  { label: "Claim", duration: 1800 },
  { label: "Receive", duration: 1500 },
  { label: "Handle", duration: 2200 },
  { label: "Send", duration: 0 }
] as const satisfies ReadonlyArray<Stage>

/** Pure UI clock. Its elapsed time drives BOTH the track and the row's currentTime.
 * Visibility suspension belongs to the caller: suspended time is never advanced. */
export class PlaybackClock {
  readonly #phase = MutableRef.make(0)
  get phase() {
    return this.#phase.current
  }
  set phase(value: number) {
    MutableRef.set(this.#phase, value)
  }
  readonly #elapsed = MutableRef.make(0)
  get elapsed() {
    return this.#elapsed.current
  }
  set elapsed(value: number) {
    MutableRef.set(this.#elapsed, value)
  }
  readonly #paused = MutableRef.make(false)
  get paused() {
    return this.#paused.current
  }
  set paused(value: boolean) {
    MutableRef.set(this.#paused, value)
  }
  readonly #focused = MutableRef.make(true)
  get focused() {
    return this.#focused.current
  }
  set focused(value: boolean) {
    MutableRef.set(this.#focused, value)
  }
  readonly #run = MutableRef.make(0)
  get run() {
    return this.#run.current
  }
  set run(value: number) {
    MutableRef.set(this.#run, value)
  }
  readonly #stages = MutableRef.make<ReadonlyArray<Stage>>([])
  constructor(stages: ReadonlyArray<Stage>) {
    MutableRef.set(this.#stages, stages)
  }
  get stages() {
    return this.#stages.current
  }

  get terminal() {
    return this.phase === this.stages.length - 1
  }
  isPlaying() {
    return !this.paused && !this.terminal
  }
  get stage() {
    return required(this.stages[this.phase], `stage ${this.phase}`)
  }
  get duration() {
    return this.stage.duration
  }
  get remaining() {
    return this.duration - this.elapsed
  }
  get ratio() {
    return Option.getOrElse(Number.divide(this.remaining, this.duration), () => 0)
  }

  advance(delta: number) {
    return this.isPlaying() && this.advanceStage(delta)
  }
  private advanceStage(delta: number) {
    MutableRef.set(this.#elapsed, Math.min(this.duration, this.elapsed + delta))

    return Boolean.match(this.remaining > 0, {
      onTrue: () => false,
      onFalse: () => {
        MutableRef.increment(this.#phase)
        MutableRef.set(this.#elapsed, 0)
        MutableRef.set(this.#focused, this.focused && !this.terminal)

        return true
      }
    })
  }
  seek(phase: number) {
    MutableRef.set(this.#phase, phase)
    MutableRef.set(this.#elapsed, 0)
    MutableRef.set(this.#paused, true)
    MutableRef.set(this.#focused, true)
    MutableRef.increment(this.#run)
  }
  reset(paused = false) {
    this.seek(0)
    MutableRef.set(this.#paused, paused)
  }
  finish() {
    this.seek(this.stages.length - 1)
    this.resume()
    MutableRef.set(this.#focused, false)
  }
  resume() {
    MutableRef.set(this.#paused, false)
  }
  pause() {
    MutableRef.set(this.#paused, true)
  }
}

export type SceneKind = "transaction" | "worker"
export interface CodeOperation {
  readonly kind: SceneKind
  readonly selector: string
  readonly first: number
  readonly last: number
  readonly phase: number
  readonly active: ReadonlyArray<number>
  readonly label: string
}
// Inclusive Shiki line ranges, token/source-checked by tests/landing/Content.test.ts.
// Claim and receipt are internal drain events, so they have stage controls but
// no invented, separately clickable source operation.
export const codeOperations: ReadonlyArray<CodeOperation> = [
  {
    kind: "transaction",
    selector: ".commit-code",
    first: 2,
    last: 2,
    phase: 0,
    active: [0],
    label: "Open transaction"
  },
  {
    kind: "transaction",
    selector: ".commit-code",
    first: 4,
    last: 4,
    phase: 1,
    active: [1],
    label: "Insert order"
  },
  {
    kind: "transaction",
    selector: ".commit-code",
    first: 6,
    last: 9,
    phase: 2,
    active: [2],
    label: "Enqueue confirmation"
  },
  {
    kind: "transaction",
    selector: ".commit-code",
    first: 10,
    last: 11,
    phase: 3,
    active: [3],
    label: "Commit transaction"
  },
  {
    kind: "transaction",
    selector: ".rollback-code",
    first: 2,
    last: 2,
    phase: 0,
    active: [0],
    label: "Open transaction"
  },
  {
    kind: "transaction",
    selector: ".rollback-code",
    first: 4,
    last: 4,
    phase: 1,
    active: [1],
    label: "Insert order"
  },
  {
    kind: "transaction",
    selector: ".rollback-code",
    first: 5,
    last: 8,
    phase: 2,
    active: [2],
    label: "Enqueue confirmation"
  },
  {
    kind: "transaction",
    selector: ".rollback-code",
    first: 9,
    last: 11,
    phase: 3,
    active: [3],
    label: "Rollback after rejection"
  },
  {
    kind: "worker",
    selector: ".worker-code",
    first: 5,
    last: 7,
    phase: 0,
    active: [0, 1, 2],
    label: "Start worker drain"
  },
  {
    kind: "worker",
    selector: ".registration-code",
    first: 2,
    last: 4,
    phase: 3,
    active: [3],
    label: "Run confirmation handler"
  },
  {
    kind: "worker",
    selector: ".registration-code",
    first: 5,
    last: 8,
    phase: 4,
    active: [4],
    label: "Call email adapter"
  }
]
