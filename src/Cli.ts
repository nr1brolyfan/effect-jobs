import * as Argument from "effect/cli/Argument"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { Jobs, Run } from "./index.js"

/** Grant access to one entire namespace, with an authenticated opaque actor reference. */
export interface Access {
  readonly admin: Jobs.Admin["Service"]
  readonly actor: Jobs.Audit["actor"]
  /** Optional inventory of the deployed consumers for missing-handler diagnostics. */
  readonly supported?: ReadonlyArray<Run.Reference>
}

const limit = Flag.Int("limit").pipe(
  Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  Flag.withDefault(20)
)

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

const audit = {
  key: Flag.String("key"),
  reason: Flag.String("reason")
}

const run = { id: Argument.String("run-id") }
const change = { ...run, options: { ...audit, revision: Flag.Int("revision") } }
const target = { target: Argument.String("target"), audit }

const collect = <A, E>(stream: Stream.Stream<A, E>, size: number) =>
  Stream.runCollect(Stream.take(stream, size))

const receipt = (row: Jobs.Receipt) => ({
  key: row.request.key,
  action: row.request.action,
  target: row.request.target,
  revision: row.request.revision,
  observedAt: row.observedAt,
  outcome: row.outcome,
  result: row.result
})

/** Build an embeddable `jobs` command. Each data operation evaluates authorize afresh. */
export const make = <E, R>(authorize: Effect.Effect<Access, E, R>) => {
  const execute = <A, Error>(operation: (access: Access) => Effect.Effect<A, Error>) =>
    authorize.pipe(
      Effect.flatMap(operation),
      Effect.flatMap((result) => encode(result).pipe(Effect.orDie)),
      Effect.flatMap((json) => Console.log(json))
    )

  const control = (
    name: "pause" | "resume" | "remove",
    method: "pause" | "resume" | "pauseTrigger" | "resumeTrigger" | "removeTrigger"
  ) =>
    Command.make(name, target, (args) =>
      execute((access) =>
        access.admin[method](args.target, { ...args.audit, actor: access.actor }).pipe(
          Effect.as({ key: args.audit.key, outcome: "Applied" })
        )
      )
    )

  const transition = (name: "pause" | "resume" | "cancel", method: "pauseRun" | "resumeRun" | "cancel") =>
    Command.make(name, change, (args) =>
      execute((access) => access.admin[method](args.id, { ...args.options, actor: access.actor }))
    )

  return Command.make("jobs").pipe(
    Command.withSubcommands([
      Command.make("status", run, (args) => execute((access) => access.admin.inspect(args.id))),
      Command.make(
        "diagnostics",
        {
          queue: Flag.String("queue").pipe(Flag.optional),
          after: Flag.Int("after").pipe(Flag.withDefault(0)),
          limit
        },
        (args) =>
          execute((access) =>
            access.admin.diagnostics({
              after: args.after,
              limit: args.limit,
              ...(Option.isSome(args.queue) && { queue: args.queue.value }),
              ...(access.supported && { supported: access.supported })
            })
          )
      ),
      Command.make(
        "runs",
        {
          queue: Flag.String("queue").pipe(Flag.optional),
          status: Flag.Literals("status", Run.State.literals).pipe(Flag.optional),
          limit
        },
        (args) =>
          execute((access) =>
            collect(
              access.admin.runs({
                ...(Option.isSome(args.queue) && { queue: args.queue.value }),
                ...(Option.isSome(args.status) && { status: args.status.value })
              }),
              args.limit
            )
          )
      ),
      Command.make("events", { ...run, after: Flag.Int("after").pipe(Flag.withDefault(0)), limit }, (args) =>
        execute((access) => collect(access.admin.events(args.id, args.after), args.limit))
      ),
      Command.make("history", { target: Flag.String("target").pipe(Flag.optional), limit }, (args) =>
        execute((access) =>
          collect(Stream.map(access.admin.history(Option.getOrUndefined(args.target)), receipt), args.limit)
        )
      ),
      Command.make("receipt", { key: audit.key }, (args) =>
        execute((access) =>
          access.admin
            .receipt(args.key)
            .pipe(Effect.map((row) => Option.getOrNull(Option.map(Option.fromNullishOr(row), receipt))))
        )
      ),
      transition("pause", "pauseRun"),
      transition("resume", "resumeRun"),
      transition("cancel", "cancel"),
      Command.make(
        "retry",
        { ...change, failed: Flag.Boolean("failed-children").pipe(Flag.withDefault(false)) },
        (args) =>
          execute((access) =>
            access.admin.retry(args.id, {
              ...args.options,
              actor: access.actor,
              ...(args.failed && { children: "failed" })
            })
          )
      ),
      Command.make(
        "reschedule",
        {
          ...change,
          at: Flag.Int("at").pipe(Flag.optional),
          delay: Flag.Int("delay").pipe(Flag.optional)
        },
        (args) =>
          execute((access) => {
            const options = { ...args.options, actor: access.actor }

            return Match.value(args).pipe(
              Match.when({ at: { _tag: "Some" }, delay: { _tag: "None" } }, ({ at }) =>
                access.admin.reschedule(args.id, { at: at.value }, options)
              ),
              Match.when({ delay: { _tag: "Some" }, at: { _tag: "None" } }, ({ delay }) =>
                access.admin.reschedule(args.id, { delay: delay.value }, options)
              ),
              Match.orElse(() => Effect.fail(new Jobs.Invalid({ field: "delay/at" })))
            )
          })
      ),
      Command.make("queue").pipe(
        Command.withSubcommands([
          Command.make("status", { name: Argument.String("name") }, (args) =>
            execute((access) =>
              access.admin.isPaused(args.name).pipe(Effect.map((paused) => ({ name: args.name, paused })))
            )
          ),
          control("pause", "pause"),
          control("resume", "resume")
        ])
      ),
      Command.make("trigger").pipe(
        Command.withSubcommands([
          control("pause", "pauseTrigger"),
          control("resume", "resumeTrigger"),
          control("remove", "removeTrigger")
        ])
      )
    ])
  )
}
