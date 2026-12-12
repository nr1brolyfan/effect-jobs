import { Schema } from "effect"

const Evidence = Schema.Struct({
  commitKnowledge: Schema.Literals(["Unknown", "NotCommitted"])
})

const hasEvidence = Schema.is(Evidence)

/** Project only the portable evidence; never forward a provider error or infer rollback. */
export const commitEvidence = (error: unknown) =>
  hasEvidence(error) ? { commitKnowledge: error.commitKnowledge } : {}
