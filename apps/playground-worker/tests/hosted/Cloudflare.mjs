// @effect-diagnostics unstableApiUsage:off
import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment"
import { CloudflareApiLive } from "@alchemy.run/cloudflare/Providers"
import { AuthProvidersLive } from "alchemy/Auth/Registry"
import { PlatformServices } from "alchemy/Util/PlatformServices"
import { Effect, Redacted } from "effect"
import { FetchHttpClient } from "effect/http"
import assert from "node:assert/strict"
import * as Target from "./Target.ts"

// Keep the full REST envelopes in memory: projecting events to display lines
// (as in `alchemy logs`) would discard fields that could contain a leak.
export async function connect(stage) {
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
  const token = Redacted.value(credentials.accessToken ?? credentials.apiToken)
  const base = `https://api.cloudflare.com/client/v4/accounts/${Target.account}/workers`
  async function api(path, query) {
    const response = await fetch(`${base}/${path}`, {
      method: query ? "POST" : "GET",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(query)
    })
    const data = await response.json()
    if (
      path.endsWith("/settings") &&
      response.status === 404 &&
      data.errors?.some((error) => error.code === 10007)
    ) {
      return undefined
    }
    assert.ok(response.ok && data.success === true)
    return data
  }

  const probe = `${stage}-probe`
  const docs = `${stage}-docs`
  async function settings(name) {
    const data = await api(`scripts/${name}/settings`)
    if (!data) {
      return undefined
    }
    const tags = data.result.tags
    assert.ok(tags.includes(`alchemy:stack:${Target.stack}`))
    assert.ok(tags.includes(`alchemy:stage:${stage}`))
    return data.result
  }

  const ownedNamespaces = new Set()
  async function inventory() {
    const namespaces = []
    let seen = 0
    for (let page = 1; ; page++) {
      assert.ok(page <= 20)
      const data = await api(`durable_objects/namespaces?page=${page}&per_page=100`)
      const info = data.result_info
      assert.equal(info.page, page)
      assert.equal(info.count, data.result.length)
      for (const namespace of data.result) {
        if (
          namespace.script === probe ||
          namespace.script === docs ||
          ownedNamespaces.has(namespace.id)
        ) {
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

  async function logs(name, from) {
    const limit = 100
    const data = await api("observability/telemetry/query", {
      queryId: "events",
      view: "events",
      timeframe: { from, to: Date.now() },
      limit,
      parameters: {
        filters: [
          { key: "$workers.scriptName", operation: "eq", type: "string", value: name }
        ]
      }
    })
    const result = data.result.events
    assert.ok(Array.isArray(result.events) && result.events.length < limit)
    assert.equal(result.count, result.events.length)
    for (const event of result.events) {
      assert.equal(event.$workers.scriptName, name)
      assert.notEqual(event.$workers.truncated, true)
    }
    return result.events
  }

  return {
    probe,
    docs,
    inventory,
    logs,
    async origins() {
      const { subdomain } = (await api("subdomain")).result
      assert.match(subdomain, /^[a-z0-9-]+$/)
      return {
        probe: `https://${probe}.${subdomain}.workers.dev`,
        docs: `https://${docs}.${subdomain}.workers.dev`
      }
    },
    async scripts() {
      return (await api(`scripts?tags=${stage}:yes`)).result
    },
    async version(name) {
      const { enabled, previews_enabled } = (await api(`scripts/${name}/subdomain`))
        .result
      assert.equal(enabled, true)
      assert.equal(previews_enabled, false)
      const { deployments } = (await api(`scripts/${name}/deployments`)).result
      const { versions } = deployments[0]
      assert.equal(versions.length, 1)
      assert.equal(versions[0].percentage, 100)
      assert.match(versions[0].version_id, /^[a-f0-9-]{36}$/)
      return versions[0].version_id
    }
  }
}
