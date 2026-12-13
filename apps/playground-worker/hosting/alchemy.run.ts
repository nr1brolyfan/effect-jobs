import * as Cloudflare from "@alchemy.run/cloudflare"
import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment"
import * as Alchemy from "alchemy"
import * as Output from "alchemy/Output"
import { Stage } from "alchemy/Stage"
import { Effect } from "effect"
import { hostname, port } from "./Target.js"

export default Alchemy.Stack(
  "EffectJobsPublicDemo",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const stage = yield* Stage
    const account = yield* CloudflareEnvironment.current

    if (stage !== "production" || account.accountId !== "86b3069c45014c13f4729d416b292bcb") {
      return yield* Effect.die("Unexpected public demo stage or Cloudflare account")
    }

    const zoneId = yield* Cloudflare.Zone.resolveZoneId({
      accountId: account.accountId,
      zone: "effect-jobs.dev",
      hostname
    }).pipe(Effect.orDie)

    const tunnel = yield* Cloudflare.Tunnel.Tunnel("Origin", {
      name: "effect-jobs-public-demo",
      configSrc: "cloudflare",
      adopt: false,
      ingress: [
        { hostname, service: `http://127.0.0.1:${port}`, originRequest: { httpHostHeader: hostname } },
        { service: "http_status:404" }
      ]
    })

    yield* Cloudflare.DNS.Record("Demo", {
      zoneId,
      name: hostname,
      type: "CNAME",
      content: tunnel.tunnelId.pipe(Output.map((id) => `${id}.cfargotunnel.com`)),
      proxied: true
    })

    return { url: `https://${hostname}/demo`, tunnelId: tunnel.tunnelId }
  })
)
