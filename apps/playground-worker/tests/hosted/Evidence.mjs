import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join } from "node:path"

export function observability(settings) {
  const { enabled, logs, traces } = settings.observability
  assert.equal(enabled, true)
  assert.equal(logs.enabled, true)
  assert.equal(logs.invocation_logs, true)
  assert.notEqual(logs.persist, false)
  assert.equal(logs.head_sampling_rate ?? 1, 1)
  assert.equal(logs.destinations?.length ?? 0, 0)
  assert.notEqual(traces?.enabled, true)
  return { logs: true, invocations: true, traces: traces?.enabled ?? null }
}

export function noLeaks(value, secrets) {
  const wire = JSON.stringify(value)
  for (const secret of [...secrets, "hosted-private-wake-marker"]) {
    assert.ok(!wire.includes(secret), "Private marker exposed")
  }
}

export function bindings(settings, keys) {
  for (const key of keys) {
    const matches = settings.bindings.filter((binding) => binding.name === key)
    assert.equal(matches.length, 1)
    assert.equal(matches[0].type, "secret_text")
    assert.equal(matches[0].text, undefined)
  }
  return Object.fromEntries(keys.map((key) => [key, "secret_text"]))
}

export function alarmEvidence(events, version) {
  const active = events.filter((event) => event.$workers.scriptVersion?.id === version)
  const triggered = active.some(
    (event) =>
      event.$workers.eventType === "fetch" &&
      event.$workers.event?.request?.method === "POST" &&
      event.$workers.event?.response?.status === 200
  )
  if (!triggered) {
    return undefined
  }
  const alarms = active.filter(
    (event) =>
      event.$workers.eventType === "alarm" &&
      event.$workers.executionModel === "durableObject" &&
      event.$workers.entrypoint === "HostedFailure" &&
      event.$workers.durableObjectId &&
      event.$metadata.requestId
  )
  const invocations = alarms.filter(
    (event) =>
      event.$metadata.type === "cf-worker-event" && event.$workers.outcome === "ok"
  )
  // Alchemy's callback message and the sanitized Cause are separate log
  // records. Require both on one invocation and a distinct later alarm.
  for (const first of invocations) {
    const sameObject = (event) =>
      event.$workers.durableObjectId === first.$workers.durableObjectId
    const messages = alarms
      .filter(
        (event) =>
          sameObject(event) &&
          event.$metadata.type === "cf-worker" &&
          event.$metadata.requestId === first.$metadata.requestId
      )
      .map((event) => JSON.stringify(event.source))
    const retry = invocations.some(
      (event) =>
        sameObject(event) &&
        event.$metadata.requestId !== first.$metadata.requestId &&
        event.timestamp > first.timestamp
    )
    if (
      retry &&
      messages.some((message) =>
        message.includes("Durable Object alarm callback failed")
      ) &&
      messages.some((message) => message.includes("WakeUnavailable"))
    ) {
      return {
        events: events.length,
        alarmInvocations: invocations.length,
        sanitizedFailure: true,
        retry: true
      }
    }
  }
  return undefined
}

export async function inspectDocs(origin, assets, signal) {
  const observations = []
  for (const [path, status, file] of [
    ["/", 200, "index.html"],
    ["/docs", 200, "docs/index.html"],
    ["/docs/start/tutorial", 301],
    ["/api/jobs", 404, "404.html"],
    ["/.env", 404, "404.html"]
  ]) {
    const response = await fetch(origin + path, {
      redirect: "manual",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)])
    })
    assert.equal(response.status, status)
    const bytes = Buffer.from(await response.arrayBuffer())
    if (file) {
      assert.ok(bytes.equals(await readFile(join(assets, file))))
      assert.match(
        response.headers.get("content-security-policy"),
        /script-src 'self' 'wasm-unsafe-eval'/
      )
      assert.equal(response.headers.get("x-content-type-options"), "nosniff")
      assert.equal(response.headers.get("x-frame-options"), "DENY")
      observations.push({
        path,
        status,
        sha256: createHash("sha256").update(bytes).digest("hex")
      })
    } else {
      assert.equal(
        new URL(response.headers.get("location"), origin).href,
        `${origin}/docs`
      )
      observations.push({ path, status })
    }
  }
  return observations
}
