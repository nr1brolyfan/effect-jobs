import type * as Workers from "@cloudflare/workers-types"
import { DurableObject } from "cloudflare:workers"
import { Effect } from "effect"
import * as Wake from "../../src/cloudflare/WakeCycle.js"
import { probe as postgres } from "../cloudflare/RealPgProbe.js"
import { probe as executor } from "./Probe.js"

declare const Response: typeof Workers.Response

interface Bindings {
  readonly PG: Workers.Hyperdrive
  readonly PROBE: Workers.DurableObjectNamespace
  readonly PROFILE: "executor" | "cloudflare"
}

export class Probe extends DurableObject<Bindings> {
  override async fetch() {
    return this.ctx.blockConcurrencyWhile(async () => {
      const checks: string[] = []
      const storage = this.ctx.storage

      const alarm: Wake.WakeAlarm["Service"] = {
        set: (at) =>
          Effect.tryPromise({
            try: () => storage.setAlarm(at),
            catch: () => new Wake.WakeUnavailable()
          }),
        clear: Effect.tryPromise({
          try: () => storage.deleteAlarm(),
          catch: () => new Wake.WakeUnavailable()
        })
      }

      try {
        const url = this.env.PG.connectionString

        const result =
          this.env.PROFILE === "executor"
            ? await Effect.runPromise(executor(url, "executor_workerd", alarm, checks))
            : await Effect.runPromise(postgres(url, "cf_workerd", alarm, checks))

        return Response.json({ ...result, nativeAlarmSet: (await storage.getAlarm()) !== null })
      } catch {
        return Response.json({ status: "FAIL", checks }, { status: 500 })
      } finally {
        await storage.deleteAlarm()
      }
    })
  }

  override async alarm() {
    await this.ctx.storage.deleteAlarm()
  }
}

export default {
  fetch(request: Workers.Request, env: Bindings) {
    return env.PROBE.get(env.PROBE.idFromName(env.PROFILE)).fetch(request)
  }
}
