import { expect, test } from "vitest"
import * as Evidence from "./Evidence.ts"

test("top-level observability alone cannot establish persisted invocation logging", () => {
  const logs = { enabled: true, invocation_logs: true, persist: true }

  for (const change of [
    { enabled: false },
    { invocation_logs: false },
    { persist: false },
    { head_sampling_rate: 0.1 }
  ]) {
    const observability = { enabled: true, logs: { ...logs, ...change } }
    expect(() => Evidence.observability({ observability })).toThrow()
  }
})

test("a missing, duplicated, plaintext or readable credential fails binding evidence", () => {
  const secret = { name: "CURSOR_KEY", type: "secret_text" }

  for (const bindings of [
    [],
    [secret, secret],
    [{ ...secret, type: "plain_text" }],
    [{ ...secret, text: "readable" }]
  ]) {
    expect(() => Evidence.bindings({ bindings }, ["CURSOR_KEY"])).toThrow()
  }
})

test("delivery needs a correlated callback failure and retry on the same object", () => {
  const scriptVersion = { id: "current" }

  const trigger = {
    $workers: {
      eventType: "fetch",
      scriptVersion,
      event: {
        request: { method: "POST" },
        response: { status: 200 }
      }
    }
  }

  const alarm = {
    timestamp: 100,
    $workers: {
      eventType: "alarm",
      scriptVersion,
      executionModel: "durableObject",
      entrypoint: "HostedFailure",
      durableObjectId: "owned",
      outcome: "ok"
    },
    $metadata: { type: "cf-worker-event", requestId: "first" }
  }

  const log = {
    ...alarm,
    $metadata: { type: "cf-worker", requestId: "first" },
    source: { message: "Durable Object alarm callback failed" }
  }

  const cause = { ...log, source: { message: "WakeUnavailable" } }

  const retry = {
    ...alarm,
    timestamp: 1100,
    $metadata: { ...alarm.$metadata, requestId: "second" }
  }

  const evidence = [trigger, alarm, log, cause, retry]
  expect(Evidence.alarmEvidence(evidence, "current")).toBeDefined()
  expect(Evidence.alarmEvidence([], "current")).toBeUndefined()
  expect(Evidence.alarmEvidence(evidence, "previous")).toBeUndefined()

  for (const missing of evidence) {
    expect(
      Evidence.alarmEvidence(
        evidence.filter((e) => e !== missing),
        "current"
      )
    ).toBeUndefined()
  }

  cause.$metadata = { ...cause.$metadata, requestId: "second" }
  expect(Evidence.alarmEvidence(evidence, "current")).toBeUndefined()
  cause.$metadata = log.$metadata
  retry.$workers = { ...retry.$workers, durableObjectId: "other" }
  expect(Evidence.alarmEvidence(evidence, "current")).toBeUndefined()
})

test("a private value anywhere in stored events invalidates the run", () => {
  const leaked = { $metadata: { error: { cause: "hosted-private-wake-marker" } } }
  expect(() => Evidence.noLeaks([leaked], [])).toThrow()
  expect(() => Evidence.noLeaks([{ other: ["private-key"] }], ["private-key"])).toThrow()
})

test("the telemetry boundary retains unmodeled nested fields and rejects incomplete or foreign pages", () => {
  const name = "synthetic-probe"
  const event = { $workers: { scriptName: name }, extra: { nested: ["private-key"] } }
  const page = (events: unknown[], count = events.length) => ({ events: { count, events } })
  const stored = Evidence.storedEvents(page([event]), name)
  expect(() => Evidence.noLeaks(stored, ["private-key"])).toThrow("Private marker exposed")
  expect(() => Evidence.storedEvents(page([event], 2), name)).toThrow()
  expect(() => Evidence.storedEvents(page([event]), "other")).toThrow()

  expect(() =>
    Evidence.storedEvents(page([{ $workers: { scriptName: name, truncated: true } }]), name)
  ).toThrow()

  expect(() => Evidence.storedEvents(page(Array.from({ length: 100 }, () => event)), name)).toThrow()
  expect(Evidence.storedEvents(page([]), name)).toEqual([])
})
