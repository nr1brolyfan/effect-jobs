import * as Definitions from "../scenarios/Definitions.js"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { Cause, Clock, Effect, Exit, Schema } from "effect"
import { HttpServerRequest } from "effect/http/HttpServerRequest"
import * as HttpRequest from "effect/http/HttpServerRequest"
import * as HttpResponse from "effect/http/HttpServerResponse"
import {
  SandboxRef,
  SandboxView,
  limits
} from "@effect-jobs/playground-contracts/Sandbox"
import {
  Ack,
  liveLimits,
  sameSandbox
} from "@effect-jobs/playground-contracts/LiveProtocol"
import {
  PlaygroundError,
  type PublicErrorCode
} from "@effect-jobs/playground-contracts/Services"
// @effect-diagnostics unstableApiUsage:off
import { SqlClient } from "effect/sql/SqlClient"
import * as OriginPolicy from "../OriginPolicy.js"
import * as Configuration from "../cloudflare/Configuration.js"
import * as DurableWake from "../cloudflare/DurableWake.js"
import * as Event from "../execution/Event.js"
import * as Http from "../server/HttpApplication.js"
import * as DemoHttp from "../demo/Http.js"

const Attachment = Schema.Struct({
  sandbox: SandboxRef,
  expiresAt: SandboxView.fields.expiresAt,
  sequence: Ack.fields.sequence,
  sentAt: Schema.Finite,
  pending: Schema.Boolean
})

const isOpen = (socket: Cloudflare.WebSocket) => socket.ws.readyState === 1
const ackDeadline = (attachment: typeof Attachment.Type) =>
  attachment.sentAt + liveLimits.ackMillis
const decodeAck = Schema.decodeUnknownEffect(Schema.fromJsonString(Ack), {
  onExcessProperty: "error"
})
const reportSocketFailure = () =>
  Effect.logWarning("Sandbox live socket operation failed")
const closeOpen = (socket: Cloudflare.WebSocket, code: number, reason: string) =>
  Effect.suspend(() =>
    isOpen(socket)
      ? socket.close(code, reason).pipe(Effect.catchDefect(reportSocketFailure))
      : Effect.void
  )

const authorityRead = <A, E, R>(read: Effect.Effect<A, E, R>) =>
  // Authority internals can fail with private provider data before projection.
  read.pipe(Effect.withTracerEnabled(false), Effect.timeout("2 seconds"))

const refusal = (code: PublicErrorCode, status: number) =>
  HttpResponse.fromWeb(Response.json({ code }, { status }))

export const implementation = Effect.gen(function* () {
  const definitions = yield* Definitions.make.pipe(Effect.orDie)

  const state = yield* Cloudflare.DurableObjectState
  const env = yield* Configuration.configuration
  return Effect.gen(function* () {
    const runtime = yield* RuntimeContext
    const local = <A, E>(effect: Effect.Effect<A, E, RuntimeContext>) =>
      effect.pipe(Effect.provideService(RuntimeContext, runtime))
    const scope = yield* state.storage.get<SandboxRef>("scope")
    let authority = scope
    const viewers = state
      .getWebSockets()
      .pipe(Effect.map((sockets) => sockets.filter(isOpen)))
    const isCurrent = (ref: SandboxRef) =>
      authorityRead(
        Event.run(
          Configuration.database(env),
          Effect.void,
          Effect.gen(function* () {
            const sql = yield* SqlClient
            const rows = yield* sql.unsafe(
              `SELECT sandbox_id FROM "${env.SCHEMA}"."sandboxes" WHERE sandbox_id=$1 AND generation=$2 AND expires_at>floor(extract(epoch FROM clock_timestamp())*1000)::bigint`,
              [ref.sandboxId, ref.generation]
            )
            return rows.length === 1
          }),
          definitions
        )
      )
    const wake = yield* DurableWake.make("live", (alarm) =>
      Effect.gen(function* () {
        const checked = authority
          ? yield* Effect.exit(isCurrent(authority))
          : Exit.succeed(false)
        if (Exit.isFailure(checked) && Cause.hasInterrupts(checked.cause)) {
          return yield* Effect.failCause(checked.cause)
        }
        // An unavailable check proves nothing about admission. Keep the durable
        // hint for the next check and continue enforcing local deadlines.
        const current = Exit.isSuccess(checked) ? checked.value : undefined
        let dirty = false
        if (current !== undefined) {
          dirty = (yield* state.storage.get<boolean>("dirty")) ?? false
          // Clear before sends: a later postcommit hint persists its own wake.
          yield* state.storage.put("dirty", false)
        } else {
          yield* Effect.logWarning("Sandbox live authority check unavailable")
        }
        let next = (yield* Clock.currentTimeMillis) + limits.reconciliationMillis
        let count = 0
        for (const socket of yield* viewers) {
          const retained = yield* Effect.gen(function* () {
            if (!isOpen(socket)) {
              return false
            }
            const attachment = yield* socket.getAttachment(Attachment)
            const now = yield* Clock.currentTimeMillis
            if (
              current === false ||
              !authority ||
              !sameSandbox(attachment.sandbox, authority) ||
              attachment.expiresAt <= now
            ) {
              yield* closeOpen(socket, 4003, "sandbox unavailable")
              return false
            }
            if (attachment.pending) {
              const deadline = ackDeadline(attachment)
              if (now >= deadline) {
                yield* closeOpen(socket, 4008, "slow viewer")
                return false
              }
              next = Math.min(next, deadline)
            } else if (current) {
              const sequence = attachment.sequence + 1
              if (!Number.isSafeInteger(sequence)) {
                yield* closeOpen(socket, 4008, "reconnect required")
                return false
              }
              const pending = { ...attachment, sequence, sentAt: now, pending: true }
              yield* socket.setAttachment(Attachment, pending)
              if (!isOpen(socket)) {
                return false
              }
              yield* socket.send(
                JSON.stringify({
                  kind: "invalidate",
                  sandbox: attachment.sandbox,
                  reason: dirty ? "jobs-changed" : "reconcile",
                  sequence
                })
              )
              next = Math.min(next, ackDeadline(pending))
            }
            next = Math.min(next, attachment.expiresAt)
            return true
          }).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.failCause(cause)
                : closeOpen(socket, 4008, "connection unavailable").pipe(Effect.as(false))
            )
          )
          if (retained) {
            count++
          }
        }
        if (count > 0) {
          yield* alarm.set(next)
        } else {
          yield* alarm.clear
        }
      })
    )
    const clearIfEmpty = local(
      state.blockConcurrencyWhile(() =>
        Effect.gen(function* () {
          if ((yield* viewers).length === 0) {
            yield* wake.clear.pipe(Effect.orDie)
          }
        })
      )
    )
    const replyToClose = (socket: Cloudflare.WebSocket, code: number) =>
      Effect.gen(function* () {
        // Hibernatable sockets can arrive here with a received Close frame
        // still awaiting a reply. 1005 describes a frame with no status.
        yield* Effect.sync(() => {
          if (socket.ws.readyState !== 2) {
            return
          }
          if (code === 1005) {
            socket.ws.close()
          } else if (
            code >= 1000 &&
            code < 5000 &&
            code !== 1004 &&
            code !== 1006 &&
            code !== 1015
          ) {
            socket.ws.close(code, "closed")
          }
        }).pipe(Effect.catchDefect(reportSocketFailure))
        yield* clearIfEmpty
      })
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpRequest.toWeb(yield* HttpServerRequest).pipe(
          Effect.orDie
        )
        const policy = OriginPolicy.make({
          configuredOrigin: env.ORIGIN,
          localPreview: env.LOCAL_PREVIEW === "true"
        })
        if (
          request.url.length > 4096 ||
          request.method !== "GET" ||
          request.headers.get("Upgrade")?.toLowerCase() !== "websocket" ||
          !policy.matches(new URL(request.url).origin, request.headers.get("Origin"))
        ) {
          return refusal("invalid-request", 400)
        }
        const admission = yield* authorityRead(
          Event.run(
            Configuration.database(env),
            Effect.void,
            new URL(request.url).pathname === "/api/demo/changes"
              ? DemoHttp.readyCurrent(env.SCHEMA)
              : Http.authenticate(request, {
                  configuredOrigin: env.ORIGIN,
                  localPreview: env.LOCAL_PREVIEW === "true"
                }).pipe(Effect.map((access) => access.sandbox)),
            definitions
          )
        ).pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(SandboxView, { onExcessProperty: "error" })
          ),
          Effect.exit
        )
        if (Exit.isFailure(admission)) {
          const cause = admission.cause
          if (Cause.hasInterrupts(cause)) {
            return yield* Effect.failCause(
              Cause.fromReasons(
                cause.reasons.map((reason) => {
                  if (Cause.isInterruptReason(reason)) {
                    return Cause.makeInterruptReason(reason.fiberId)
                  }
                  const unavailable = new PlaygroundError({ code: "unavailable" })
                  return Cause.isFailReason(reason)
                    ? Cause.makeFailReason(unavailable)
                    : Cause.makeDieReason(unavailable)
                })
              )
            )
          }
          const [reason] = cause.reasons
          if (
            cause.reasons.length === 1 &&
            reason &&
            Cause.isFailReason(reason) &&
            reason.error instanceof PlaygroundError &&
            (reason.error.code === "sandbox-expired" ||
              reason.error.code === "stale-generation")
          ) {
            return refusal(reason.error.code, 403)
          }
          return refusal("unavailable", 503)
        }
        const authorized = admission.value
        return yield* state.blockConcurrencyWhile(() =>
          Effect.gen(function* () {
            if (authorized.expiresAt <= (yield* Clock.currentTimeMillis)) {
              return refusal("sandbox-expired", 403)
            }
            if (authority && !sameSandbox(authority, authorized.ref)) {
              return refusal("stale-generation", 403)
            }
            if ((yield* viewers).length >= liveLimits.viewers) {
              return refusal("limit-reached", 429)
            }
            if (!authority) {
              yield* state.storage.put("scope", authorized.ref)
              authority = authorized.ref
            }
            const [response, socket] = yield* Cloudflare.upgrade()
            const now = yield* Clock.currentTimeMillis
            yield* socket
              .setAttachment(Attachment, {
                sandbox: authorized.ref,
                expiresAt: authorized.expiresAt,
                sequence: 1,
                sentAt: now,
                pending: true
              })
              .pipe(Effect.orDie)
            yield* socket.send(
              JSON.stringify({
                kind: "ready",
                sandbox: authorized.ref,
                reason: "reconcile",
                sequence: 1
              })
            )
            yield* wake
              .earlier(
                Math.min(
                  now + limits.reconciliationMillis,
                  now + liveLimits.ackMillis,
                  authorized.expiresAt
                )
              )
              .pipe(Effect.orDie)
            return response
          })
        )
      }),
      notifyCommitted: (sandbox: SandboxRef) =>
        local(
          state.blockConcurrencyWhile(() =>
            Effect.gen(function* () {
              if (
                !authority ||
                !sameSandbox(authority, sandbox) ||
                (yield* viewers).length === 0
              ) {
                return
              }
              yield* state.storage.put("dirty", true)
              yield* wake
                .earlier((yield* Clock.currentTimeMillis) + liveLimits.coalesceMillis)
                .pipe(Effect.orDie)
            })
          )
        ),
      webSocketMessage: (socket: Cloudflare.WebSocket, message: string | ArrayBuffer) =>
        Effect.gen(function* () {
          if (!isOpen(socket)) {
            return
          }
          if (typeof message !== "string" || message.length > liveLimits.messageBytes) {
            return yield* closeOpen(socket, 4008, "invalid message")
          }
          const ack = yield* decodeAck(message)
          const attachment = yield* socket.getAttachment(Attachment)
          const now = yield* Clock.currentTimeMillis
          if (
            attachment.expiresAt <= now ||
            !authority ||
            !sameSandbox(attachment.sandbox, authority)
          ) {
            return yield* closeOpen(socket, 4003, "sandbox unavailable")
          }
          if (attachment.pending && now >= ackDeadline(attachment)) {
            return yield* closeOpen(socket, 4008, "slow viewer")
          }
          if (ack.sequence !== attachment.sequence) {
            return yield* closeOpen(socket, 4008, "invalid message")
          }
          if (attachment.pending && isOpen(socket)) {
            yield* socket.setAttachment(Attachment, { ...attachment, pending: false })
          }
        }).pipe(Effect.catch(() => closeOpen(socket, 4008, "invalid message"))),
      webSocketClose: replyToClose,
      webSocketError: (socket: Cloudflare.WebSocket) =>
        closeOpen(socket, 1011, "closed").pipe(Effect.andThen(clearIfEmpty))
    }
  })
})

export class SandboxLive extends Cloudflare.DurableObject<SandboxLive>()(
  "SandboxLive",
  implementation
) {}
