import * as Cookies from "@effect-jobs/playground-contracts/Cookies"
import { Command, Launch } from "@effect-jobs/playground-contracts/Dashboard"
import { Clock, Effect, Exit, Schema, Scope, Semaphore } from "effect"
import { Run } from "effect-jobs"
import * as Dashboard from "../src/Dashboard.js"
import * as OriginPolicy from "../src/OriginPolicy.js"
import { open } from "./Database.js"
import { headers, page } from "./Page.js"

const empty = (status: number) => new Response(null, { status, headers })
const json = (value: unknown) => Response.json(value, { headers })

const cookie = (request: Request, name: string) => {
  const entries = request.headers
    .get("Cookie")
    ?.split(";")
    .map((value) => value.trim())
    .filter((value) => value.startsWith(`${name}=`))

  return entries?.length === 1 ? entries[0]!.slice(name.length + 1) : undefined
}

interface Session {
  readonly scope: Scope.Closeable
  readonly expires: number
  readonly sandbox: string
  readonly csrf: string
  readonly database: Effect.Success<ReturnType<typeof open>>
  remaining: number
}

export const preview = Effect.fnUntraced(function* (configuredOrigin: string, localPrivate: boolean) {
  const policy = OriginPolicy.make({ configuredOrigin, localPreview: true })
  const scope = yield* Effect.scope
  const demo = yield* open(scope, null)
  const sessions = new Map<string, Session>()
  const admission = yield* Semaphore.make(1)

  const expire = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis

    for (const [credential, session] of sessions) {
      if (session.expires <= now) {
        sessions.delete(credential)
        yield* Scope.close(session.scope, Exit.void)
      }
    }
  })

  yield* Effect.forever(Effect.andThen(Effect.sleep("1 minute"), expire)).pipe(Effect.forkScoped)

  return Effect.fnUntraced(
    function* (request: Request) {
      const { origin, pathname, searchParams } = new URL(request.url)

      if (!policy.resolve(origin)) {
        return empty(403)
      }

      const read = request.method === "GET"

      if (read && (pathname === "/demo" || (localPrivate && pathname === "/jobs"))) {
        return new Response(page, { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } })
      }

      const id = searchParams.get("id") ?? undefined

      if (id !== undefined && !Schema.is(Run.Id)(id)) {
        return empty(400)
      }

      if (read && pathname === "/api/demo") {
        return json(yield* Dashboard.read(null, id).pipe(Effect.provide(demo.context)))
      }

      if (!localPrivate || !pathname.startsWith("/api/jobs")) {
        return empty(404)
      }

      if (
        !read &&
        (request.method !== "POST" ||
          !policy.matches(origin, request.headers.get("Origin")) ||
          request.headers.get("Content-Type") !== "application/json")
      ) {
        return empty(403)
      }

      const names = Cookies.names(origin, true)
      const credential = cookie(request, names.credential)
      const session = credential ? sessions.get(credential) : undefined
      const now = yield* Clock.currentTimeMillis

      if (!read && pathname === "/api/jobs/session") {
        if (session && session.expires > now) {
          return empty(204)
        }

        return yield* admission.withPermit(
          Effect.gen(function* () {
            yield* expire

            if (sessions.size >= 12) {
              return empty(429)
            }

            const owner = yield* Scope.fork(scope, "sequential")
            const sandbox = crypto.randomUUID()
            const csrf = crypto.randomUUID()
            const token = crypto.randomUUID()

            const database = yield* open(owner, sandbox).pipe(
              Effect.onError(() => Scope.close(owner, Exit.void))
            )

            sessions.set(token, {
              database,
              scope: owner,
              sandbox,
              csrf,
              expires: now + 3_600_000,
              remaining: 100
            })

            const response = empty(204)
            const flags = "; Path=/; Max-Age=3600; SameSite=Strict"
            response.headers.append("Set-Cookie", `${names.credential}=${token}; HttpOnly${flags}`)
            response.headers.append("Set-Cookie", `${names.csrf}=${csrf}${flags}`)

            return response
          })
        )
      }

      if (!session || session.expires <= now) {
        return empty(401)
      }

      const { sandbox, database } = session

      if (read) {
        if (pathname !== "/api/jobs") {
          return empty(404)
        }

        return json(yield* Dashboard.read(sandbox, id).pipe(Effect.provide(database.context)))
      }

      if (request.headers.get("X-CSRF") !== session.csrf || cookie(request, names.csrf) !== session.csrf) {
        return empty(403)
      }

      const body = yield* Effect.tryPromise(() => request.text())

      // A slow upload can outlive the session that admitted its headers.
      if (session.expires <= (yield* Clock.currentTimeMillis)) {
        return empty(401)
      }

      if (body.length > 2048) {
        return empty(413)
      }

      const strict = { onExcessProperty: "error" } as const

      if (pathname === "/api/jobs/launch" || pathname === "/api/jobs/launched") {
        const input = yield* Schema.decodeEffect(Schema.fromJsonString(Launch))(body, strict)

        if (input.sandbox !== sandbox) {
          return empty(403)
        }

        if (pathname === "/api/jobs/launched") {
          const run = yield* Dashboard.launched(database.db, input)

          return run ? json(run) : empty(202)
        }

        if (session.remaining-- <= 0) {
          return empty(429)
        }

        return json(yield* Dashboard.launch(database.db, input).pipe(Effect.provide(database.context)))
      }

      if (pathname !== "/api/jobs/operator" && pathname !== "/api/jobs/receipt") {
        return empty(404)
      }

      const command = yield* Schema.decodeEffect(Schema.fromJsonString(Command))(body, strict)

      if (command.sandbox !== sandbox) {
        return empty(403)
      }

      const lookup = pathname === "/api/jobs/receipt"

      if (!lookup && session.remaining-- <= 0) {
        return empty(429)
      }

      const receipt = yield* (lookup ? Dashboard.receipt(command) : Dashboard.operate(command)).pipe(
        Effect.provide(database.context)
      )

      return receipt ? json(receipt) : empty(202)
    },
    Effect.catchTags({
      SchemaError: () => Effect.succeed(empty(400)),
      Conflict: () => Effect.succeed(empty(409))
    }),
    Effect.catchCause(() => Effect.succeed(empty(503)))
  )
})
