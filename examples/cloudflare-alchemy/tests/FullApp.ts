import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { createPool } from "drizzle-orm/postgres/client"
import * as Schema from "effect/Schema"
import * as Runtime from "miniflare"
import { makeDevelopmentProvider } from "./DevelopmentProvider.ts"
const database = process.env.EXAMPLE_TEST_DATABASE_URL

const manifest = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      entry: Schema.NonEmptyString,
      files: Schema.NonEmptyArray(Schema.NonEmptyString)
    })
  )
)(readFileSync(".toolchain/full-app-entry.json", "utf8"))

assert.equal(manifest.entry, resolve(".toolchain/full-app", manifest.files[0]))
const provider = makeDevelopmentProvider()

const mf = new Runtime.Miniflare(
  Runtime.convertV4MiniflareOptions({
    modules: manifest.files.map((path) => ({
      type: "ESModule",
      path: resolve(".toolchain/full-app", path)
    })),
    compatibilityDate: "2026-10-01",
    compatibilityFlags: ["nodejs_compat"],
    durableObjects: {
      BillingCoordinator: { className: "BillingCoordinator", useSQLite: true }
    },
    durableObjectsPersist: false,
    hyperdrives: {
      JobsPostgres: database ?? "postgres://unused:unused@127.0.0.1:5432/unused"
    },
    bindings: {
      EXAMPLE_DATABASE_URL: database ?? "postgres://unused:unused@127.0.0.1:5432/unused",
      EXAMPLE_PROVIDER_URL: "https://provider.invalid/deliver"
    },
    outboundService: (request) => {
      assert.equal(new URL(request.url).hostname, "provider.invalid")

      return provider.accept(request)
    }
  })
)

const issue = (body: unknown, credential = "Bearer development-alice") =>
  mf.dispatchFetch("https://example.invalid/issue", {
    method: "POST",
    headers: { authorization: credential, "content-type": "application/json" },
    body: JSON.stringify(body)
  })

try {
  assert.equal((await issue({}, "invalid")).status, 403)

  assert.equal(
    (await issue({ tenantId: "tenant-b", invoiceId: "invoice-b", requestId: "full-app" })).status,
    400
  )

  if (database) {
    assert.equal((await issue({ invoiceId: "invoice-b", requestId: "full-cross" })).status, 403)
    assert.equal((await issue({ invoiceId: "invoice-reject", requestId: "rollback-request" })).status, 503)
    const request = { invoiceId: "invoice-a", requestId: "full-app" }
    const first = await issue(request)
    assert.equal(first.status, 200)
    const value = await first.json()
    assert(Schema.is(Schema.Struct({ jobId: Schema.NonEmptyString }))(value))
    const duplicate = await issue(request)
    assert.equal(duplicate.status, 200)
    assert.deepEqual(await duplicate.json(), value)

    const reader = createPool({
      url: database,
      connectTimeout: 2000,
      statementTimeout: 2000,
      max: 1,
      reconnect: false
    })

    try {
      const deadline = Date.now() + 15_000
      let state

      do {
        const { rows } = await reader.query(
          "SELECT state FROM alchemy_example.jobs WHERE id = $1",
          [value.jobId],
          { mode: "object" }
        )

        state = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ state: Schema.String })))(rows)[0]
          ?.state

        if (state === "Completed") {
          break
        }

        await new Promise((resolve) => setTimeout(resolve, 100))
      } while (Date.now() < deadline)

      assert.equal(state, "Completed", "the returned job must finalize before host disposal")
    } finally {
      await reader.end()
    }

    assert.equal(
      provider.effects.size,
      1,
      "real maintained Worker -> DO callback -> PG drain -> idempotent provider"
    )

    assert(provider.effects.has(value.jobId))

    console.log(
      "complete maintained Alchemy Worker/DO layers, Hyperdrive invocation, atomic receipt replay, native callback PG drain and provider PASS"
    )
  } else {
    console.log("complete maintained Alchemy native Worker/DO bootstrap and admission PASS; PG NotTested")
  }
} finally {
  await mf.dispose()
}
