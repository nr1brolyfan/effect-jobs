import { Effect } from "effect"
import { Jobs } from "effect-jobs"

// #region actions
type Cancellation = Jobs.Audit & { readonly revision: number }

export const cancelReport = (id: string, change: Cancellation) =>
  Effect.flatMap(Jobs.Admin, (admin) => admin.cancel(id, change))
// #endregion actions

// #region cleanup
export const sweep = Effect.gen(function* () {
  const admin = yield* Jobs.Admin
  let page = yield* admin.cleanup({ limit: 50 })

  while (page.next !== null) {
    page = yield* admin.cleanup({ limit: 50, after: page.next })
  }
})
// #endregion cleanup
