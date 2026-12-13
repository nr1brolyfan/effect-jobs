import type * as Workers from "@cloudflare/workers-types"
import * as Live from "@effect-jobs/playground-contracts/LiveProtocol"
import { SandboxRef } from "@effect-jobs/playground-contracts/Sandbox"
import { JobsRead } from "@effect-jobs/playground-contracts/Services"
import { Effect, Option, Schema } from "effect"
import { headers, page } from "../hosting/Page.js"
import { hostname } from "../hosting/Target.js"
import { reads } from "../src/demo/Routes.js"
import * as Definitions from "../src/scenarios/Definitions.js"
import { response } from "../src/server/HttpDiagnostics.js"
import * as Cursor from "../src/server/read/CursorCodec.js"
import * as Read from "../src/server/read/HttpRead.js"
import * as Reads from "./Reads.js"
import * as Runtime from "./Runtime.js"

declare const WebSocketPair: typeof Workers.WebSocketPair

const origin = `https://${hostname}`
const missing = () => response({ code: "not-found" }, 404)
const unavailable = () => response({ code: "unavailable" }, 503)
const limited = () => response({ code: "limit-reached" }, 429)

const attachment = Schema.decodeUnknownSync(
  Schema.Struct({ sandbox: SandboxRef, sequence: Live.Ack.fields.sequence, until: Schema.Finite })
)

const ack = Schema.decodeUnknownOption(Schema.fromJsonString(Live.Ack), { onExcessProperty: "error" })

const send = (socket: Workers.WebSocket, sandbox: SandboxRef, sequence: number) => {
  const signal: Live.Signal = {
    kind: sequence === 1 ? "ready" : "invalidate",
    sandbox,
    reason: "reconcile",
    sequence
  }

  socket.serializeAttachment({ sandbox, sequence, until: Date.now() + Live.liveLimits.ackMillis })
  socket.send(JSON.stringify(signal))
}

export class Demo {
  private readonly definitions = Effect.runSync(Definitions.make)
  private readonly reader: Promise<typeof JobsRead.Service>
  private minute = 0
  private count = 0
  // The dashboard periodically reconciles even with an open socket. Reuse
  // identical list reads only between writes in this single-writer object.
  private readonly pages = new Map<string, string>()
  private revision = 0
  private writing = false

  constructor(private readonly ctx: Workers.DurableObjectState) {
    const secret = Runtime.initialize(ctx.storage)
    const definitions = this.definitions

    this.reader = ctx.blockConcurrencyWhile(() =>
      Effect.runPromise(
        Effect.gen(function* () {
          const key = yield* Effect.tryPromise(() =>
            crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, [
              "sign",
              "verify"
            ])
          )

          return yield* Reads.make(ctx.storage).pipe(
            Effect.provideService(Cursor.CursorCodec, Cursor.make(key)),
            Effect.provideService(Definitions.Definitions, definitions)
          )
        })
      )
    )
  }

  async alarm() {
    const storage = this.ctx.storage
    await storage.setAlarm(Date.now() + 60000)

    const result = await Effect.runPromise(
      Runtime.tick(storage, this.definitions, () => {
        this.pages.clear()
        this.revision++
        this.writing = true
      })
    ).finally(() => {
      if (this.writing) {
        this.revision++
      }

      this.writing = false
    })

    const sandbox = Runtime.current(storage.sql)
    const sockets = this.ctx.getWebSockets()
    await storage.setAlarm(Date.now() + (result.published ? (sockets.length ? 8000 : 150000) : 1000))

    for (const socket of sockets) {
      if (socket.readyState !== 1) {
        continue
      }

      const data = attachment(socket.deserializeAttachment())

      if (!sandbox || !Live.sameSandbox(sandbox.ref, data.sandbox)) {
        socket.close(1001)
      } else if (data.until === 0) {
        if (result.changed || data.sequence === 1) {
          send(socket, sandbox.ref, data.sequence + 1)
        }
      } else if (data.until <= Date.now()) {
        socket.close(1008)
      }
    }
  }

  webSocketMessage(socket: Workers.WebSocket, message: string | ArrayBuffer) {
    const data = attachment(socket.deserializeAttachment())

    const parsed =
      typeof message === "string" && message.length <= Live.liveLimits.messageBytes
        ? ack(message)
        : Option.none()

    if (Option.isNone(parsed) || parsed.value.sequence !== data.sequence || Date.now() >= data.until) {
      socket.close(1008)

      return
    }

    socket.serializeAttachment({ ...data, until: 0 })
  }

  async fetch(request: Request) {
    const minute = Math.floor(Date.now() / 60000)

    if (minute !== this.minute) {
      this.count = 0
      this.minute = minute
    }

    if (++this.count > 600) {
      return limited()
    }

    const storage = this.ctx.storage
    const path = new URL(request.url).pathname
    const alarm = await storage.getAlarm()

    if (alarm === null) {
      await storage.setAlarm(Date.now() + 100)
    }

    const sandbox = Runtime.current(storage.sql)

    if (!sandbox) {
      return unavailable()
    }

    if (path === "/api/demo") {
      return response(sandbox)
    }

    if (path === "/api/demo/changes") {
      if (this.ctx.getWebSockets().length >= Live.liveLimits.viewers) {
        return limited()
      }

      const pair = new WebSocketPair()
      this.ctx.acceptWebSocket(pair[1])
      send(pair[1], sandbox.ref, 1)

      if (alarm !== null && alarm > Date.now() + 5000) {
        await storage.setAlarm(Date.now() + 5000)
      }

      const init: ResponseInit & { webSocket: Workers.WebSocket } = { status: 101, webSocket: pair[0] }

      return new Response(null, init)
    }

    const operation = reads.get(path)

    if (!operation) {
      return missing()
    }

    const cacheable = operation === "list" || operation === "problems"
    const key = `${sandbox.ref.generation}:${request.url}`
    const cached = this.pages.get(key)

    if (cached) {
      return new Response(cached, {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff"
        }
      })
    }

    const revision = this.revision

    const res = await Effect.runPromise(
      Read.handle({ sandbox }, request, operation).pipe(Effect.provideService(JobsRead, await this.reader))
    )

    if (cacheable && res.ok && !this.writing && this.pages.size < 32) {
      const body = await res.text()

      if (this.revision === revision && this.pages.size < 32) {
        this.pages.set(key, body)
      }

      return new Response(body, { headers: res.headers })
    }

    return res
  }
}

interface Env {
  readonly ASSETS: { fetch(request: Request): Promise<Response> }
  readonly DEMO: { getByName(name: string): { fetch(request: Request): Promise<Response> } }
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url)
    const path = url.pathname

    if (url.origin !== origin || request.url.length > 4096 || !["GET", "HEAD"].includes(request.method)) {
      return missing()
    }

    if (path === "/") {
      return new Response(null, { status: 302, headers: { ...headers, Location: `/demo${url.search}` } })
    }

    if (path === "/demo" || /^\/demo\/jobs\/[^/]+$/u.test(path)) {
      return new Response(page, { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } })
    }

    if (path === "/Client.js" || path === "/Jobs.css") {
      const asset = await env.ASSETS.fetch(request)

      return new Response(asset.body, {
        status: asset.status,
        headers: { ...headers, "Content-Type": path === "/Client.js" ? "text/javascript" : "text/css" }
      })
    }

    const upgrade = path === "/api/demo/changes"

    if (request.method !== "GET" || (!upgrade && path !== "/api/demo" && !reads.has(path))) {
      return missing()
    }

    if (
      upgrade &&
      (request.headers.get("origin") !== origin ||
        request.headers.get("upgrade")?.toLowerCase() !== "websocket")
    ) {
      return response({ code: "invalid-request" }, 400)
    }

    return env.DEMO.getByName("public").fetch(request).catch(unavailable)
  }
}
