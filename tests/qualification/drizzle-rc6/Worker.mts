import type { DurableObjectNamespace, Hyperdrive } from "@cloudflare/workers-types"
import { DurableObject } from "cloudflare:workers"
import { qualifyRollback } from "./Rollback.mjs"
import { qualify, drain } from "./Transaction.mjs"

interface Bindings {
  DB: Hyperdrive
  DRIVER_VERSION: string
  COORDINATOR: DurableObjectNamespace<Probe>
}
export class Probe extends DurableObject<Bindings> {
  async produce() {
    await qualify(this.env.DB.connectionString)
    await qualifyRollback(this.env.DB.connectionString, this.env.DRIVER_VERSION)
    await this.ctx.storage.setAlarm(Date.now())
  }
  async alarm() {
    await drain(this.env.DB.connectionString)
    await this.ctx.storage.put("drained", true)
  }
  status() {
    return this.ctx.storage.get<boolean>("drained")
  }
}

export default {
  async fetch(request: Request, env: Bindings) {
    const stub = env.COORDINATOR.getByName("reports")

    if (new URL(request.url).pathname === "/produce") {
      await stub.produce()

      return new Response("produced")
    }

    return new Response((await stub.status()) ? "drained" : "pending")
  }
}
