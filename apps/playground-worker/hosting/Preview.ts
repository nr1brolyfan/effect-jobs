import * as Cookies from "@effect-jobs/playground-contracts/Cookies"
import { Command, Launch } from "@effect-jobs/playground-contracts/Dashboard"
import { Run } from "effect-jobs"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Clock from "effect/Clock"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Number from "effect/Number"
import * as Option from "effect/Option"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as String from "effect/String"
import * as Dashboard from "../src/Dashboard.js"
import * as OriginPolicy from "../src/OriginPolicy.js"
import { open } from "./Database.js"
import { headers, page } from "./Page.js"
import { secureRandom } from "./Uuid.js"

const empty = (status: number) => new Response(null, { status, headers })
const json = (value: unknown) => Response.json(value, { headers })

const cookie = (request: Request, name: string) => {
  const entries = Array.filter(
    Array.map(String.split(request.headers.get("Cookie") ?? "", ";"), String.trim),
    String.startsWith(`${name}=`)
  )

  return Array.head(entries).pipe(
    Option.filter(() => entries.length === 1),
    Option.map(String.slice(name.length + 1)),
    Option.getOrUndefined
  )
}

class Rejected extends Data.TaggedError("Rejected")<{ readonly status: number }> {}

const rejectWhen = (condition: boolean, status: number) =>
  Effect.fail(new Rejected({ status })).pipe(Effect.when(Effect.succeed(condition)))

const pendingOrJson = (value: unknown) =>
  Option.match(Option.fromNullishOr(value), { onNone: () => empty(202), onSome: json })

interface Session {
  readonly scope: Scope.Closeable
  readonly expires: number
  readonly sandbox: string
  readonly csrf: string
  readonly database: Effect.Success<ReturnType<typeof open>>
  readonly remaining: Ref.Ref<number>
}

export const preview = Effect.fnUntraced(function* (configuredOrigin: string, localPrivate: boolean) {
  const random = yield* secureRandom
  const policy = OriginPolicy.make({ configuredOrigin, localPreview: true })
  const scope = yield* Effect.scope
  const demo = yield* open(scope, null)
  const sessions = new Map<string, Session>()
  const admission = yield* Semaphore.make(1)

  const expire = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis

    yield* Effect.forEach(
      sessions,
      ([credential, session]) =>
        Effect.gen(function* () {
          sessions.delete(credential)
          yield* Scope.close(session.scope, Exit.void)
        }).pipe(Effect.when(Effect.succeed(session.expires <= now && sessions.get(credential) === session))),
      { discard: true }
    )
  })

  yield* Effect.forever(Effect.andThen(Effect.sleep("1 minute"), expire)).pipe(Effect.forkScoped)

  const consume = Effect.fnUntraced(function* (session: Session) {
    const previous = yield* Ref.getAndUpdate(session.remaining, Number.decrement)
    yield* rejectWhen(previous <= 0, 429)
  })

  const issue = (names: ReturnType<typeof Cookies.names>, now: number) =>
    admission.withPermit(
      Effect.gen(function* () {
        yield* expire

        yield* rejectWhen(sessions.size >= 12, 429)

        const owner = yield* Scope.fork(scope, "sequential")
        const sandbox = yield* random.uuidV4()
        const csrf = yield* random.uuidV4()
        const token = yield* random.uuidV4()

        const database = yield* open(owner, sandbox).pipe(Effect.onError(() => Scope.close(owner, Exit.void)))

        sessions.set(token, {
          database,
          scope: owner,
          sandbox,
          csrf,
          expires: now + 3_600_000,
          remaining: yield* Ref.make(100)
        })

        const response = empty(204)
        const flags = "; Path=/; Max-Age=3600; SameSite=Strict"
        response.headers.append("Set-Cookie", `${names.credential}=${token}; HttpOnly${flags}`)
        response.headers.append("Set-Cookie", `${names.csrf}=${csrf}${flags}`)

        return response
      })
    )

  const write = Effect.fnUntraced(function* (
    request: Request,
    pathname: string,
    csrfName: string,
    session: Session
  ) {
    const { sandbox, database } = session

    yield* rejectWhen(
      request.headers.get("X-CSRF") !== session.csrf || cookie(request, csrfName) !== session.csrf,
      403
    )

    const body = yield* Effect.tryPromise(() => request.text())

    // A slow upload can outlive the session that admitted its headers.
    yield* rejectWhen(session.expires <= (yield* Clock.currentTimeMillis), 401)

    yield* rejectWhen(body.length > 2048, 413)

    const strict = { onExcessProperty: "error" } as const

    return yield* Boolean.match(pathname === "/api/jobs/launch" || pathname === "/api/jobs/launched", {
      onTrue: () =>
        Effect.gen(function* () {
          const input = yield* Schema.decodeEffect(Schema.fromJsonString(Launch))(body, strict)

          yield* rejectWhen(input.sandbox !== sandbox, 403)

          return yield* Boolean.match(pathname === "/api/jobs/launched", {
            onTrue: () => Dashboard.launched(database.db, input).pipe(Effect.map(pendingOrJson)),
            onFalse: () =>
              consume(session).pipe(
                Effect.andThen(() =>
                  Dashboard.launch(database.db, input).pipe(Effect.provide(database.context))
                ),
                Effect.map(json)
              )
          })
        }),
      onFalse: () =>
        Effect.gen(function* () {
          yield* rejectWhen(pathname !== "/api/jobs/operator" && pathname !== "/api/jobs/receipt", 404)

          const command = yield* Schema.decodeEffect(Schema.fromJsonString(Command))(body, strict)

          yield* rejectWhen(command.sandbox !== sandbox, 403)

          const lookup = pathname === "/api/jobs/receipt"

          yield* consume(session).pipe(Effect.when(Effect.succeed(!lookup)))

          return yield* Boolean.match(lookup, {
            onTrue: () => Dashboard.receipt(command),
            onFalse: () => Dashboard.operate(command)
          }).pipe(Effect.provide(database.context), Effect.map(pendingOrJson))
        })
    })
  })

  const privateRoute = Effect.fnUntraced(function* (
    request: Request,
    origin: string,
    pathname: string,
    id?: string
  ) {
    const read = request.method === "GET"
    yield* rejectWhen(!localPrivate || !String.startsWith(pathname, "/api/jobs"), 404)

    yield* rejectWhen(
      !read &&
        (request.method !== "POST" ||
          !policy.matches(origin, request.headers.get("Origin")) ||
          request.headers.get("Content-Type") !== "application/json"),
      403
    )

    const names = Cookies.names(origin, true)
    const credential = cookie(request, names.credential)
    const existing = sessions.get(credential ?? "")
    const now = yield* Clock.currentTimeMillis

    const active = Option.filter(Option.fromNullishOr(existing), (session) => session.expires > now)

    return yield* Boolean.match(!read && pathname === "/api/jobs/session", {
      onTrue: () =>
        Option.match(active, { onSome: () => Effect.succeed(empty(204)), onNone: () => issue(names, now) }),
      onFalse: () =>
        Effect.gen(function* () {
          const session = yield* Effect.fromOption(active).pipe(
            Effect.mapError(() => new Rejected({ status: 401 }))
          )

          const { sandbox, database } = session

          return yield* Boolean.match(read, {
            onTrue: () =>
              Effect.gen(function* () {
                yield* rejectWhen(pathname !== "/api/jobs", 404)

                return json(yield* Dashboard.read(sandbox, id).pipe(Effect.provide(database.context)))
              }),
            onFalse: () => write(request, pathname, names.csrf, session)
          })
        })
    })
  })

  return Effect.fnUntraced(
    function* (request: Request) {
      const { origin, pathname, searchParams } = new URL(request.url)

      yield* rejectWhen(!policy.resolve(origin), 403)

      const read = request.method === "GET"

      const servePage = read && (pathname === "/demo" || (localPrivate && pathname === "/jobs"))

      return yield* Boolean.match(servePage, {
        onTrue: () =>
          Effect.succeed(
            new Response(page, { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } })
          ),
        onFalse: () =>
          Effect.gen(function* () {
            const id = yield* Option.match(Option.fromNullishOr(searchParams.get("id")), {
              onNone: () => Effect.succeed(undefined),
              onSome: Schema.decodeEffect(Run.Id)
            })

            return yield* Boolean.match(read && pathname === "/api/demo", {
              onTrue: () => Dashboard.read(null, id).pipe(Effect.provide(demo.context), Effect.map(json)),
              onFalse: () => privateRoute(request, origin, pathname, id)
            })
          })
      })
    },
    Effect.catchTags({
      Rejected: ({ status }) => Effect.succeed(empty(status)),
      SchemaError: () => Effect.succeed(empty(400)),
      Conflict: () => Effect.succeed(empty(409))
    }),
    Effect.catchCause(() => Effect.succeed(empty(503)))
  )
})
