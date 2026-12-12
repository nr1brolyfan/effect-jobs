// @effect-diagnostics unstableApiUsage:off
import { Cause, Effect, Exit, Option, Tracer } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import { CurrentTransformer } from "effect/sql/Statement"

// Effect SQL 4.1.3 owns the execution and settlement. Intercept only its span
// writes: the driver and the application still receive the original exits.
const tracing = Effect.gen(function* () {
  const host = yield* Tracer.Tracer
  const transform = yield* CurrentTransformer
  const underlying = new WeakMap<Tracer.AnySpan, Tracer.Span>()
  const statements = new WeakSet<Tracer.Span>()
  let transaction: Tracer.Span | undefined

  const start = (options: Parameters<Tracer.Tracer["span"]>[0]) =>
    host.span({
      ...options,
      parent: Option.map(options.parent, (parent) => underlying.get(parent) ?? parent)
    })

  const protect = (span: Tracer.Span, isOwned: () => boolean): Tracer.Span => {
    const methods: Pick<Tracer.Span, "end" | "attribute" | "event" | "addLinks"> = {
      end(time, exit) {
        if (!isOwned()) {
          return span.end(time, exit)
        }
        span.attribute(
          "playground.native.outcome",
          Exit.isSuccess(exit) ? "success" : "unknown"
        )
        span.end(time, Exit.void)
      },
      attribute(key, value) {
        if (key !== "db.query.text" || !isOwned()) {
          span.attribute(key, value)
        }
      },
      event: span.event.bind(span),
      addLinks: span.addLinks.bind(span)
    }
    // The host can return a frozen span or implement its fields as getters.
    const wrapped = new Proxy(Object.create(span) as Tracer.Span, {
      get(_target, key) {
        return Object.hasOwn(methods, key)
          ? Reflect.get(methods, key)
          : Reflect.get(span, key, span)
      }
    })
    underlying.set(wrapped, span)
    return wrapped
  }

  const owner = Tracer.make({
    context: host.context,
    span(options) {
      const span = start(options)
      if (
        transaction === undefined &&
        options.kind === "internal" &&
        options.name === "sql.transaction"
      ) {
        transaction = protect(span, () => true)
        return transaction
      }
      // The pinned owner uses direct client children for native controls.
      if (
        options.kind === "client" &&
        Option.isSome(options.parent) &&
        options.parent.value === transaction
      ) {
        return protect(span, () => true)
      }
      return span
    }
  })
  const callback = Tracer.make({
    context: host.context,
    span(options) {
      const span = start(options)
      if (options.kind !== "client") {
        return span
      }
      const candidate = protect(span, () => statements.has(candidate))
      return candidate
    }
  })

  const statementsOnly = <A, E, R>(body: Effect.Effect<A, E, R>) =>
    body.pipe(
      Effect.provideService(CurrentTransformer, (statement, sql, fiber, span) => {
        // This hook identifies the actual SQL span before compilation.
        // Caller spans can use the same name and kind as the driver.
        statements.add(span)
        return transform === undefined
          ? Effect.succeed(statement)
          : transform(statement, sql, fiber, span)
      }),
      Effect.withTracer(callback)
    )
  return { owner, statementsOnly }
})

/** Protect statements outside transactions too, including auth, demo and live reads. */
export const withStatements = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.flatMap(tracing, (trace) => trace.statementsOnly(body))

// Effect 4.1's failing native cleanup upgrades body failures to defects. Retain
// only the exact body prefix captured in this execution; extra cleanup reasons
// remain intact. The native client still owns begin/commit/rollback and release.
export const withTransaction = <A, E, R>(
  client: Pick<SqlClient, "withTransaction">,
  body: Effect.Effect<A, E, R>
) =>
  Effect.suspend(() => {
    let bodyCause: Cause.Cause<E> | undefined
    const guarded = body.pipe(
      Effect.tapCause((cause) =>
        Effect.sync(() => {
          bodyCause = cause
        })
      )
    )
    return tracing
      .pipe(
        Effect.flatMap((trace) =>
          client
            .withTransaction(trace.statementsOnly(guarded))
            .pipe(Effect.withTracer(trace.owner))
        )
      )
      .pipe(
        Effect.catchCause((cause) => {
          const original = bodyCause
          if (
            original === undefined ||
            original.reasons.length > cause.reasons.length ||
            !original.reasons.every((reason, index) => {
              const current = cause.reasons[index]
              return (
                current === reason ||
                (Cause.isFailReason(reason) &&
                  current !== undefined &&
                  Cause.isDieReason(current) &&
                  current.defect === reason.error)
              )
            })
          ) {
            return Effect.failCause(cause)
          }
          return Effect.failCause(
            Cause.fromReasons([
              ...original.reasons,
              ...cause.reasons.slice(original.reasons.length)
            ])
          )
        })
      )
  })
