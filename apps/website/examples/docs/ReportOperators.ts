import { Effect, Option, Stream } from "effect"
import { Jobs } from "effect-jobs"

// #region actions
type Cancellation = Jobs.Audit & { readonly revision: number }

export const cancelReport = (id: string, change: Cancellation) =>
  Effect.flatMap(Jobs.Admin, (admin) => admin.cancel(id, change))
// #endregion actions

// #region cleanup
export const sweep = Effect.gen(function* () {
  const admin = yield* Jobs.Admin
  const first: Jobs.CleanupOptions = { limit: 50 }

  yield* Stream.paginate(first, (options) =>
    Effect.map(admin.cleanup(options), (page) => [
      [page],
      Option.map(Option.fromNullishOr(page.next), (after) => ({ limit: 50, after }))
    ])
  ).pipe(Stream.runDrain)
})
// #endregion cleanup
