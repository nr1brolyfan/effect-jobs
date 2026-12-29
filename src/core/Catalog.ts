import { Effect, Pipeable, Predicate } from "effect"
import type { Contract } from "./Codec.js"
import { Invalid } from "./Errors.js"
import type { Handler } from "./Job.js"
import { identity } from "./Model.js"
import { Name } from "./Policy.js"

export interface Installation<J extends Contract, R> {
  readonly _tag: "Installation"
  readonly jobs: ReadonlyArray<J>
  readonly handlers: ReadonlyArray<Handler<J, R>>
  readonly validate: Effect.Effect<void, Invalid>
}

export type Binding<J extends Contract, R> = Handler<J, R> | Installation<J, R>
export type Requirements<B> = B extends Binding<Contract, infer R> ? R : never
type JobsOf<B> = B extends Binding<infer J, unknown> ? J : never
type Key<J extends Contract> = J extends Contract ? `${J["name"]}@${J["version"]}` : never
export type NonOverlapping<
  Items extends readonly unknown[],
  Seen extends string = never
> = Items extends readonly [infer First, ...infer Rest]
  ? Extract<Key<JobsOf<First>>, Seen> extends never
    ? NonOverlapping<Rest, Seen | Key<JobsOf<First>>>
    : never
  : unknown

export interface Group<J extends Contract> extends Pipeable.Pipeable {
  readonly _tag: "Group"
  readonly name: string
  readonly jobs: ReadonlyArray<J>
  readonly validate: Effect.Effect<void, Invalid>
  readonly handlers: <const B extends ReadonlyArray<Binding<J, unknown>>>(
    ...bindings: B & NonOverlapping<B> & ([Exclude<J, JobsOf<B[number]>>] extends [never] ? unknown : never)
  ) => Installation<J, Requirements<B[number]>>
}

export const isGroup = <J extends Contract>(value: J | Group<J>): value is Group<J> =>
  Predicate.isTagged(value, "Group")

export const validate = (name: string, contracts: ReadonlyArray<Contract>) =>
  Effect.suspend(() =>
    Name.makeOption(name)._tag === "None" || new Set(contracts.map(identity)).size !== contracts.length
      ? Effect.fail(new Invalid({ field: "catalog" }))
      : Effect.void
  )

export const flatten = <J extends Contract, R>(bindings: ReadonlyArray<Binding<J, R>>) =>
  bindings.flatMap((binding) => (binding._tag === "Handler" ? [binding] : binding.handlers))

export const check = (bindings: ReadonlyArray<Binding<Contract, unknown>>) =>
  Effect.forEach(bindings, (entry) => (entry._tag === "Handler" ? Effect.void : entry.validate), {
    discard: true
  })

const group = <J extends Contract>(
  name: string,
  jobs: ReadonlyArray<J>,
  nested: Effect.Effect<void, Invalid>
): Group<J> => {
  const verify = Effect.andThen(nested, validate(name, jobs))

  function handlers<const B extends ReadonlyArray<Binding<J, unknown>>>(
    ...bindings: B & NonOverlapping<B> & ([Exclude<J, JobsOf<B[number]>>] extends [never] ? unknown : never)
  ): Installation<J, Requirements<B[number]>>

  function handlers(...bindings: ReadonlyArray<Binding<J, unknown>>): Installation<J, unknown> {
    const handlers = Object.freeze(flatten(bindings))

    return Object.freeze({
      _tag: "Installation" as const,
      jobs,
      handlers,
      validate: Effect.gen(function* () {
        yield* verify
        yield* check(bindings)

        if (handlers.length !== jobs.length || jobs.some((job) => !handlers.some((h) => h.job === job))) {
          return yield* new Invalid({ field: "handlers" })
        }
      })
    })
  }

  return Object.freeze({
    _tag: "Group" as const,
    name,
    jobs: Object.freeze(jobs),
    validate: verify,
    handlers,
    ...Pipeable.Prototype
  })
}

export const make = (name: string): Group<never> => group<never>(name, [], Effect.void)

export const add =
  <Next extends Contract>(entry: Next | Group<Next>) =>
  <J extends Contract>(
    self: Group<J> & (Extract<Key<J>, Key<Next>> extends never ? unknown : never)
  ): Group<J | Next> =>
    isGroup(entry)
      ? group(self.name, [...self.jobs, ...entry.jobs], Effect.andThen(self.validate, entry.validate))
      : group(self.name, [...self.jobs, entry], self.validate)
