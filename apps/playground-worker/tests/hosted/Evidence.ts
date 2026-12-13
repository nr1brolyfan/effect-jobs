import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import * as Schema from "effect/Schema"

const Logging = Schema.Struct({
  observability: Schema.Struct({
    enabled: Schema.Boolean,
    logs: Schema.Struct({
      enabled: Schema.Boolean,
      invocation_logs: Schema.Boolean,
      persist: Schema.Boolean.pipe(Schema.optionalKey),
      head_sampling_rate: Schema.Number.pipe(Schema.NullOr, Schema.optionalKey),
      destinations: Schema.Array(Schema.Unknown).pipe(Schema.NullOr, Schema.optionalKey)
    }),
    traces: Schema.Struct({ enabled: Schema.Boolean.pipe(Schema.optionalKey) }).pipe(
      Schema.NullOr,
      Schema.optionalKey
    )
  })
})

const Bindings = Schema.Struct({
  bindings: Schema.Array(
    Schema.Struct({
      name: Schema.String.pipe(Schema.optionalKey),
      type: Schema.String,
      text: Schema.Unknown.pipe(Schema.optionalKey)
    })
  )
})

export function observability(settings: unknown) {
  const { enabled, logs, traces } = Schema.decodeUnknownSync(Logging)(settings).observability
  assert.equal(enabled, true)
  assert.equal(logs.enabled, true)
  assert.equal(logs.invocation_logs, true)
  assert.notEqual(logs.persist, false)
  assert.equal(logs.head_sampling_rate ?? 1, 1)
  assert.equal(logs.destinations?.length ?? 0, 0)
  assert.notEqual(traces?.enabled, true)

  return { logs: true, invocations: true, traces: traces?.enabled ?? null }
}

export function noLeaks(value: unknown, secrets: readonly string[]) {
  const wire = JSON.stringify(value)
  assert(wire)

  for (const secret of [...secrets, "hosted-private-wake-marker"]) {
    assert.ok(!wire.includes(secret), "Private marker exposed")
  }
}

export function bindings(settings: unknown, keys: readonly string[]) {
  const { bindings } = Schema.decodeUnknownSync(Bindings)(settings)

  for (const key of keys) {
    const matches = bindings.filter((binding) => binding.name === key)
    assert.equal(matches.length, 1)
    assert.equal(matches[0]?.type, "secret_text")
    assert.equal(matches[0]?.text, undefined)
  }

  return Object.fromEntries(keys.map((key) => [key, "secret_text"]))
}

export const eventLimit = 100

const Logs = Schema.Struct({
  events: Schema.Struct({
    count: Schema.Int,
    events: Schema.Array(
      Schema.Struct({
        $workers: Schema.Struct({
          scriptName: Schema.String,
          truncated: Schema.Boolean.pipe(Schema.optionalKey)
        })
      })
    )
  })
})

export function storedEvents(result: unknown, name: string) {
  // Narrow the original object: no field may be stripped before noLeaks.
  assert(Schema.is(Logs)(result))
  const { count, events } = result.events
  assert(events.length < eventLimit)
  assert.equal(count, events.length)

  for (const event of events) {
    assert.equal(event.$workers.scriptName, name)
    assert.notEqual(event.$workers.truncated, true)
  }

  return events
}

const Event = Schema.Struct({
  timestamp: Schema.Number.pipe(Schema.optionalKey),
  $workers: Schema.Struct({
    eventType: Schema.String.pipe(Schema.optionalKey),
    executionModel: Schema.String.pipe(Schema.optionalKey),
    entrypoint: Schema.String.pipe(Schema.optionalKey),
    durableObjectId: Schema.String.pipe(Schema.optionalKey),
    outcome: Schema.String.pipe(Schema.optionalKey),
    scriptVersion: Schema.Struct({ id: Schema.String }).pipe(Schema.optionalKey),
    event: Schema.Struct({
      request: Schema.Struct({ method: Schema.String }).pipe(Schema.optionalKey),
      response: Schema.Struct({ status: Schema.Number }).pipe(Schema.optionalKey)
    }).pipe(Schema.optionalKey)
  }),
  $metadata: Schema.Struct({
    type: Schema.String.pipe(Schema.optionalKey),
    requestId: Schema.String.pipe(Schema.optionalKey)
  }).pipe(Schema.optionalKey),
  source: Schema.Unknown.pipe(Schema.optionalKey)
})

export function alarmEvidence(input: readonly unknown[], version: string) {
  const events = Schema.decodeUnknownSync(Schema.Array(Event))(input)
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
      event.$metadata?.requestId
  )

  const invocations = alarms.filter(
    (event) => event.$metadata?.type === "cf-worker-event" && event.$workers.outcome === "ok"
  )

  // Alchemy's callback message and the sanitized Cause are separate log
  // records. Require both on one invocation and a distinct later alarm.
  for (const first of invocations) {
    const sameObject = (event: typeof Event.Type) =>
      event.$workers.durableObjectId === first.$workers.durableObjectId

    const messages = alarms
      .filter(
        (event) =>
          sameObject(event) &&
          event.$metadata?.type === "cf-worker" &&
          event.$metadata.requestId === first.$metadata?.requestId
      )
      .map((event) => JSON.stringify(event.source) ?? "")

    const retry = invocations.some(
      (event) =>
        sameObject(event) &&
        event.$metadata?.requestId !== first.$metadata?.requestId &&
        first.timestamp !== undefined &&
        event.timestamp !== undefined &&
        event.timestamp > first.timestamp
    )

    if (
      retry &&
      messages.some((message) => message.includes("Durable Object alarm callback failed")) &&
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

export async function inspectDocs(origin: string, assets: string, signal: AbortSignal) {
  const observations = []

  for (const [path, status, file] of [
    ["/", 200, "index.html"],
    ["/docs", 200, "docs/index.html"],
    ["/docs/start/tutorial", 301],
    ["/api/jobs", 404, "404.html"],
    ["/.env", 404, "404.html"]
  ] as const) {
    const response = await fetch(origin + path, {
      redirect: "manual",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)])
    })

    assert.equal(response.status, status)
    const bytes = Buffer.from(await response.arrayBuffer())

    if (file) {
      assert.ok(bytes.equals(await readFile(join(assets, file))))

      assert.match(
        response.headers.get("content-security-policy") ?? "",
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
      const location = response.headers.get("location")
      assert(location)
      assert.equal(new URL(location, origin).href, `${origin}/docs`)
      observations.push({ path, status })
    }
  }

  return observations
}
