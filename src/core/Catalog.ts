import * as Array from "effect/Array"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Filter from "effect/Filter"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Pipeable from "effect/Pipeable"
import * as Predicate from "effect/Predicate"
import * as Result from "effect/Result"
import type { Contract } from "./Codec.ts"
import { Invalid } from "./Errors.ts"
import type { Handler } from "./Job.ts"
import { identity } from "./Model.ts"
import { Name } from "./Policy.ts"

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

type Entries<J extends Contract> = Pick<Group<J>, "jobs" | "validate">
type Nested<J extends Contract> = Entries<J> & Pick<Group<J>, "_tag">

export function entries<J extends Contract>(entry: J | Group<J>): Entries<J>

export function entries(entry: Contract | Nested<Contract>): Entries<Contract> {
  const nested = Filter.fromPredicate((value: Contract | Nested<Contract>): value is Nested<Contract> =>
    Predicate.isTagged(value, "Group")
  )

  return Result.match(nested(entry), {
    onSuccess: (group) => group,
    onFailure: (job) => ({ jobs: [job], validate: Effect.void })
  })
}

export const validate = (name: string, contracts: ReadonlyArray<Contract>) =>
  Effect.suspend(() =>
    Effect.fail(new Invalid({ field: "catalog" })).pipe(
      Effect.when(
        Effect.succeed(
          Option.isNone(Name.makeOption(name)) ||
            new Set(Array.map(contracts, identity)).size !== contracts.length
        )
      ),
      Effect.asVoid
    )
  )

export const flatten = <J extends Contract, R>(bindings: ReadonlyArray<Binding<J, R>>) =>
  Array.flatMap(bindings, (binding) =>
    Match.value(binding).pipe(
      Match.tag("Handler", (handler) => [handler]),
      Match.tag("Installation", (installation) => installation.handlers),
      Match.exhaustive
    )
  )

export const check = (bindings: ReadonlyArray<Binding<Contract, unknown>>) =>
  Effect.forEach(
    bindings,
    (entry) =>
      Match.value(entry).pipe(
        Match.tag("Handler", () => Effect.void),
        Match.tag("Installation", (installation) => installation.validate),
        Match.exhaustive
      ),
    { discard: true }
  )

const group = <J extends Contract>(
  name: string,
  jobs: ReadonlyArray<J>,
  nested: Effect.Effect<void, Invalid>
): Group<J> => {
  const verify = Effect.andThen(nested, validate(name, jobs))
  const { Group, Installation } = Data.taggedEnum<Group<J> | Installation<J, unknown>>()

  function handlers<const B extends ReadonlyArray<Binding<J, unknown>>>(
    ...bindings: B & NonOverlapping<B> & ([Exclude<J, JobsOf<B[number]>>] extends [never] ? unknown : never)
  ): Installation<J, Requirements<B[number]>>

  function handlers(...bindings: ReadonlyArray<Binding<J, unknown>>): Installation<J, unknown> {
    const handlers = Object.freeze(flatten(bindings))

    const validate = Effect.gen(function* () {
      yield* verify
      yield* check(bindings)

      yield* Effect.fail(new Invalid({ field: "handlers" })).pipe(
        Effect.when(
          Effect.succeed(
            handlers.length !== jobs.length ||
              Array.some(jobs, (job) => !Array.some(handlers, (h) => h.job === job))
          )
        )
      )
    })

    return Object.freeze(Installation({ jobs, handlers, validate }))
  }

  return Object.freeze(
    Group({
      name,
      jobs: Object.freeze(jobs),
      validate: verify,
      handlers,
      ...Pipeable.Prototype
    })
  )
}

export const make = (name: string): Group<never> => group<never>(name, [], Effect.void)

export const add =
  <Next extends Contract>(entry: Next | Group<Next>) =>
  <J extends Contract>(
    self: Group<J> & (Extract<Key<J>, Key<Next>> extends never ? unknown : never)
  ): Group<J | Next> => {
    const nested = entries<Next>(entry)

    return group<J | Next>(
      self.name,
      [...self.jobs, ...nested.jobs],
      Effect.andThen(self.validate, nested.validate)
    )
  }
