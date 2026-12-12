import * as FailureCodes from "../../../src/FailureCode.js"
import { Result } from "effect"
import { describe, expect, it } from "vitest"
import * as L from "../../../src/JobLifecycle.js"
import * as S from "../../../src/JobStore.js"
import * as R from "../../../src/internal/lifecycle/Reconciliation.js"
import {
  active,
  claimed,
  finalizationRequest,
  now,
  ownership,
  request,
  token
} from "./fixtures.js"

const value = Result.getOrThrow
describe("reconciliation evidence", () => {
  it.each([-1, 0, 1])("claim read usable-time equality + %i", (offset) => {
    expect(value(R.inspectClaim(token, claimed(), now + 60 + offset, 10))._tag).toBe(
      offset <= 0 ? "Owned" : "InsufficientLease"
    )
  })
  it("claim read covers absent, wrong-token, expired and malformed rows", () => {
    expect(value(R.inspectClaim(token, null, now, 10))._tag).toBe("NotOwned")
    expect(value(R.inspectClaim("ffff", claimed(), now, 10))._tag).toBe("NotOwned")
    expect(value(R.inspectClaim(token, claimed(), now + 100, 10))._tag).toBe(
      "InsufficientLease"
    )
    expect(
      Result.isFailure(
        R.inspectClaim(
          token,
          { ...claimed(), ownership: { ...ownership(), lifecycleVersion: 2 } },
          now,
          10
        )
      )
    ).toBe(true)
    expect(
      Result.isFailure(
        R.inspectClaim(
          token,
          { ...claimed(), snapshot: active({ leaseToken: null }) },
          now,
          10
        )
      )
    ).toBe(true)
    expect(Result.isFailure(R.inspectClaim("invalid", null, now, 10))).toBe(true)
    expect(Result.isFailure(R.inspectClaim(token, null, 0, 10))).toBe(true)
    expect(Result.isFailure(R.inspectClaim(token, null, now, 0))).toBe(true)
  })
  it.each([
    L.JobFinalizations.Complete(),
    L.JobFinalizations.Retry({ code: FailureCodes.define({ value: "temporary" }).value }),
    L.JobFinalizations.Retry({
      code: FailureCodes.define({ value: "temporary" }).value,
      retryBefore: now + 6
    }),
    L.JobFinalizations.Dead({ code: FailureCodes.define({ value: "rejected" }).value }),
    L.JobFinalizations.Isolate({
      code: FailureCodes.define({ value: "malformed" }).value
    })
  ])("exact reconciliation of $._tag", (command) => {
    const input = finalizationRequest(command)
    const applied = value(L.finalize(input.before, input.ownership, command, now + 1))
    expect(value(R.inspectFinalization(input, applied, now + 200, input))._tag).toBe(
      "Applied"
    )
    expect(value(R.inspectFinalization(input, applied, now + 200))._tag).toBe(
      command._tag === "Dead" || command._tag === "Retry" ? "Unknown" : "Applied"
    )
    expect(value(R.inspectFinalization(input, input.before, now + 1))._tag).toBe(
      "StillOwned"
    )
    expect(value(R.inspectFinalization(input, input.before, now + 100))._tag).toBe(
      "OwnershipLost"
    )
    expect(value(R.inspectFinalization(input, null, now))._tag).toBe("OwnershipLost")
    for (const change of [
      { lifecycleVersion: 3 },
      { lastFailureCode: "different" },
      { availableAt: now + 99 },
      { finalizedAttempts: 2 },
      { stalledCount: 1 },
      { policy: { ...applied.policy, maxFinalizedAttempts: 4 } }
    ]) {
      expect(
        value(R.inspectFinalization(input, { ...applied, ...change }, now + 200))._tag
      ).toBe("OwnershipLost")
    }
  })
  it("reconciliation validates the original ownership, snapshot and time", () => {
    const input = finalizationRequest()
    expect(
      Result.isFailure(
        R.inspectFinalization(
          { ...input, ownership: { ...input.ownership, leaseToken: "ffff" } },
          null,
          now
        )
      )
    ).toBe(true)
    expect(Result.isFailure(R.inspectFinalization(input, {}, now))).toBe(true)
    expect(Result.isFailure(R.inspectFinalization(input, null, 0))).toBe(true)
    const before = active({ lifecycleVersion: Number.MAX_SAFE_INTEGER })
    expect(
      value(
        R.inspectFinalization(
          { ...input, before, ownership: ownership(before) },
          before,
          now
        )
      )._tag
    ).toBe("StillOwned")
  })
  it.each([
    { ...request, supportedCatalog: [] },
    { ...request, queue: "invalid queue" },
    { ...request, leaseToken: "invalid" },
    { ...request, supportedCatalog: [{ queue: "other", name: "invoice", version: 1 }] },
    { ...request, supportedCatalog: [{ queue: "billing", name: "invoice", version: 0 }] },
    { ...request, secret: "private" }
  ])("invalid claim request %j", (input) => {
    expect(Result.isFailure(S.validateClaimRequest(input))).toBe(true)
  })
  it("accepts supported application catalog", () =>
    expect(value(S.validateClaimRequest(request))).toEqual(request))
})
