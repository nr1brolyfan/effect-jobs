import { Effect } from "effect"
import { Jobs } from "effect-jobs"

// #region actions
export const cancelReport = (id: string, audit: Jobs.Audit) =>
  Effect.gen(function* () {
    const admin = yield* Jobs.Admin
    const observed = yield* admin.inspect(id)

    return yield* admin.cancel(id, { ...audit, revision: observed.revision })
  })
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
