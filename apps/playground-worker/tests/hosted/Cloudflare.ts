import assert from "node:assert/strict"
// @effect-diagnostics unstableApiUsage:off
import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment"
import { CloudflareApiLive } from "@alchemy.run/cloudflare/Providers"
import { AuthProvidersLive } from "alchemy/Auth/Registry"
import { PlatformServices } from "alchemy/Util/PlatformServices"
import { Effect, Redacted, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import * as Evidence from "./Evidence.ts"
import * as Target from "./Target.ts"

const Missing = Schema.Struct({ errors: Schema.Array(Schema.Struct({ code: Schema.Int })) })
const Success = Schema.Struct({ success: Schema.Literal(true), result: Schema.Unknown })
const Settings = Schema.Struct({ tags: Schema.Array(Schema.String) })

const Namespace = Schema.Struct({
  id: Schema.NonEmptyString,
  script: Schema.String.pipe(Schema.NullOr, Schema.optionalKey),
  class: Schema.String.pipe(Schema.NullOr, Schema.optionalKey)
})

const Inventory = Schema.Struct({
  result: Schema.Array(Namespace),
  result_info: Schema.Struct({ page: Schema.Int, count: Schema.Int, total_count: Schema.Int })
})

const Scripts = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    has_assets: Schema.Boolean.pipe(Schema.optionalKey),
    has_modules: Schema.Boolean.pipe(Schema.optionalKey)
  })
)

const Subdomain = Schema.Struct({ subdomain: Schema.String })
const Published = Schema.Struct({ enabled: Schema.Literal(true), previews_enabled: Schema.Literal(false) })

const Deployments = Schema.Struct({
  deployments: Schema.Array(
    Schema.Struct({
      versions: Schema.Array(Schema.Struct({ percentage: Schema.Number, version_id: Schema.String }))
    })
  )
})

// Keep the full REST envelopes in memory: projecting events to display lines
// (as in `alchemy logs`) would discard fields that could contain a leak.
export async function connect(stage: string) {
  const credentials = await Effect.runPromise(
    CloudflareEnvironment.current.pipe(
      Effect.provide(CloudflareApiLive()),
      Effect.provide(AuthProvidersLive),
      Effect.provide(FetchHttpClient.layer),
      Effect.provide(PlatformServices),
      Effect.scoped
    )
  )

  assert.equal(credentials.accountId, Target.account)
  assert(credentials.type !== "apiKey")
  const token = Redacted.value(credentials.type === "oauth" ? credentials.accessToken : credentials.apiToken)
  const base = `https://api.cloudflare.com/client/v4/accounts/${Target.account}/workers`

  async function api(path: string, query?: object) {
    const response = await fetch(`${base}/${path}`, {
      method: query ? "POST" : "GET",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(query ? { body: JSON.stringify(query) } : {})
    })

    const data: unknown = await response.json()

    if (
      path.endsWith("/settings") &&
      response.status === 404 &&
      Schema.is(Missing)(data) &&
      data.errors.some((error) => error.code === 10007)
    ) {
      return undefined
    }

    assert.ok(response.ok && Schema.is(Success)(data))

    return data
  }

  const probe = `${stage}-probe`
  const docs = `${stage}-docs`

  async function settings(name: string) {
    const data = await api(`scripts/${name}/settings`)

    if (!data) {
      return undefined
    }

    assert(Schema.is(Settings)(data.result))
    const tags = data.result.tags
    assert.ok(tags.includes(`alchemy:stack:${Target.stack}`))
    assert.ok(tags.includes(`alchemy:stage:${stage}`))

    return data.result
  }

  const ownedNamespaces = new Set<string>()

  async function inventory() {
    const namespaces = []
    let seen = 0

    for (let page = 1; ; page++) {
      assert.ok(page <= 20)
      const data = await api(`durable_objects/namespaces?page=${page}&per_page=100`)
      assert(Schema.is(Inventory)(data))
      const info = data.result_info
      assert.equal(info.page, page)
      assert.equal(info.count, data.result.length)

      for (const namespace of data.result) {
        if (namespace.script === probe || namespace.script === docs || ownedNamespaces.has(namespace.id)) {
          assert.ok(namespace.id)
          ownedNamespaces.add(namespace.id)
          namespaces.push(namespace)
        }
      }

      seen += data.result.length

      if (seen === info.total_count) {
        break
      }

      assert.ok(info.count > 0 && seen < info.total_count)
    }

    return { probe: await settings(probe), docs: await settings(docs), namespaces }
  }

  async function logs(name: string, from: number) {
    const data = await api("observability/telemetry/query", {
      queryId: "events",
      view: "events",
      timeframe: { from, to: Date.now() },
      limit: Evidence.eventLimit,
      parameters: {
        filters: [{ key: "$workers.scriptName", operation: "eq", type: "string", value: name }]
      }
    })

    return Evidence.storedEvents(data?.result, name)
  }

  return {
    probe,
    docs,
    inventory,
    logs,
    async origins() {
      const { subdomain } = Schema.decodeUnknownSync(Subdomain)((await api("subdomain"))?.result)
      assert.match(subdomain, /^[a-z0-9-]+$/)

      return {
        probe: `https://${probe}.${subdomain}.workers.dev`,
        docs: `https://${docs}.${subdomain}.workers.dev`
      }
    },
    async scripts() {
      return Schema.decodeUnknownSync(Scripts)((await api(`scripts?tags=${stage}:yes`))?.result)
    },
    async version(name: string) {
      assert(Schema.is(Published)((await api(`scripts/${name}/subdomain`))?.result))

      const { deployments } = Schema.decodeUnknownSync(Deployments)(
        (await api(`scripts/${name}/deployments`))?.result
      )

      assert(deployments[0])
      const { versions } = deployments[0]
      assert.equal(versions.length, 1)
      assert.equal(versions[0]?.percentage, 100)
      assert.match(versions[0].version_id, /^[a-f0-9-]{36}$/)

      return versions[0].version_id
    }
  }
}
