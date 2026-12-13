import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import * as Runtime from "miniflare"

const mode = process.argv[2]
assert(mode === "native" || mode === "optional")

const mf = new Runtime.Miniflare(
  Runtime.convertV4MiniflareOptions({
    modules: true,
    script: readFileSync(mode === "native" ? "Worker.js" : "OptionalWorker.js", "utf8"),
    compatibilityDate: "2026-10-01",
    compatibilityFlags: ["nodejs_compat"],
    durableObjects: mode === "native" ? { PROBE: { className: "Probe", useSQLite: true } } : {},
    durableObjectsPersist: false,
    // Reject all outgoing HTTP calls. The probe performs no PostgreSQL queries.
    outboundService: () => new Response("Outbound denied", { status: 403 })
  })
)

const fetchProbe = async (path: string) => {
  const response = await mf.dispatchFetch("https://probe.invalid/" + path)
  assert.equal(response.status, 200)

  return response.json()
}

const nativeProbe = async () => {
  const native = await fetchProbe("native")

  assert.deepEqual(native, {
    noActive: "transaction-required",
    commitKnowledge: "NotCommitted"
  })

  const wake = await fetchProbe("wake")

  assert.deepEqual(wake, {
    result: { _tag: "Idle", claimed: 0, recovered: 0 },
    alarmSet: true
  })

  console.log(
    JSON.stringify({
      runtime: "local-workerd",
      native,
      wake,
      postgres: "NotTested",
      hosted: "NotTested"
    })
  )
}

try {
  if (mode === "native") {
    await nativeProbe()
  } else {
    assert.deepEqual(await fetchProbe(""), {
      pgClientConstructor: "function",
      nativeDrizzleFactory: "function"
    })

    console.log("Local workerd optional pg/Drizzle imports PASS; database operations NotTested")
  }
} finally {
  await mf.dispose()
}
