import { Data } from "effect"

export type DrainResult = Data.TaggedEnum<{
  Idle: { readonly claimed: number; readonly recovered: number }
  MoreWork: { readonly claimed: number; readonly recovered: number }
  Backoff: {
    readonly phase: "claim" | "recovery" | "reconciliation"
    readonly claimed: number
    /** Acknowledged prefix only; excludes the batch that forced backoff. */
    readonly recovered: number
    /** Evidence about the failed recovery batch, never about the prefix. */
    readonly commitKnowledge?: "Unknown" | "NotCommitted"
    readonly reason?: "JobPolicyIncompatible"
  }
}>
export const DrainResult = Data.taggedEnum<DrainResult>()
