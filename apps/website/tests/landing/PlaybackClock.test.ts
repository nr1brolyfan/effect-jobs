import * as Array from "effect/Array"
import { expect, test } from "vitest"
import { PlaybackClock, transactionStages, workerStages } from "../../src/components/landing/PlaybackClock.ts"

test("countdown starts full, drains, then the next actual phase starts full", () => {
  const clock = new PlaybackClock(transactionStages)
  expect(clock.ratio).toBe(1)
  expect(clock.advance(700)).toBe(false)
  expect(clock.remaining).toBe(1500)
  expect(clock.phase).toBe(0)
  expect(clock.advance(1500)).toBe(true)
  expect(clock.phase).toBe(1)
  expect(clock.ratio).toBe(1)
})

test("pause preserves remaining time; resume never restarts a phase", () => {
  const clock = new PlaybackClock(workerStages)
  clock.seek(1)
  clock.resume()
  clock.advance(650)
  clock.pause()
  expect(clock.advance(10000)).toBe(false)
  expect(clock.elapsed).toBe(650)
  expect(clock.remaining).toBe(1150)
  clock.resume()
  expect(clock.advance(1149)).toBe(false)
  expect(clock.phase).toBe(1)
  expect(clock.advance(1)).toBe(true)
  expect(clock.phase).toBe(2)
  expect(clock.ratio).toBe(1)
})

test("all manual seeks reset their own clock and pause, including rapid repeated seeks", () => {
  const clock = new PlaybackClock(workerStages)

  Array.forEach(Array.range(0, 999), (index) => {
    const phase = index % workerStages.length
    clock.seek(phase)
    expect(clock.phase).toBe(phase)
    expect(clock.elapsed).toBe(0)
    expect(clock.paused).toBe(true)
    clock.advance(10000)
    expect(clock.phase).toBe(phase)
  })
})

test("terminal states are finite, idle source stays readable, replay is a fresh clock", () => {
  const clock = new PlaybackClock(transactionStages)

  Array.forEach(Array.range(0, 2), () => {
    clock.advance(2200)
  })

  expect(clock.terminal).toBe(true)
  expect(clock.ratio).toBe(0)
  expect(clock.focused).toBe(false)
  expect(clock.advance(100000)).toBe(false)
  clock.reset()
  expect(clock.phase).toBe(0)
  expect(clock.remaining).toBe(2200)
  expect(clock.focused).toBe(true)
  expect(clock.paused).toBe(false)
  clock.finish()
  expect(clock.terminal).toBe(true)
  expect(clock.focused).toBe(false)
})
