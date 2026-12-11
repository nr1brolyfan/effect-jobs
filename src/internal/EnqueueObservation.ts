/** Marks enqueue services that never acknowledge a durable commit. */
export const NonDurableEnqueue = Symbol.for("effect-jobs/internal/nonDurableEnqueue")
