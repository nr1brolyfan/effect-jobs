import assert from "node:assert/strict"
import { Pool } from "drizzle-orm/postgres/client"
import { Cause, Effect, Exit, Redacted } from "effect"
import { openInvocation } from "../src/Invocation.js"
assert(process.env.EXAMPLE_TEST_DATABASE_URL)

const settings = {
  databaseUrl: Redacted.make(process.env.EXAMPLE_TEST_DATABASE_URL),
  providerUrl: "https://unused.invalid"
}

// oxlint-disable-next-line typescript/unbound-method -- The probe calls the original with the pool receiver.
const end = Pool.prototype.end
const releases: Array<{ pool: Pool; sizeBeforeEnd: number }> = []

Pool.prototype.end = async function (...args) {
  const sizeBeforeEnd = this.size
  await end.apply(this, args)
  releases.push({ pool: this, sizeBeforeEnd })
}

try {
  const pools = new Set<Pool>()

  for (const [mode, use] of [
    ["success", Effect.void],
    ["failure", Effect.fail("synthetic-failure")],
    ["defect", Effect.die("synthetic-defect")],
    ["interruption", Effect.interrupt]
  ] as const) {
    const previous = releases.length

    const result = await Effect.runPromiseExit(
      Effect.scoped(Effect.flatMap(openInvocation(settings), () => use))
    )

    assert.equal(releases.length, previous + 1, `${mode}: pool.end must finish once`)
    const release = releases.at(-1)
    assert(release)
    assert(release.sizeBeforeEnd > 0, `${mode}: pool had a real connection`)
    assert.equal(release.pool.size, 0, `${mode}: no physical connection remains`)
    assert(!pools.has(release.pool), `${mode}: invocation owned a fresh pool`)
    pools.add(release.pool)

    if (mode === "success") {
      assert(Exit.isSuccess(result))
      continue
    }

    assert(Exit.isFailure(result))
    const [reason] = result.cause.reasons
    assert.equal(result.cause.reasons.length, 1)
    assert(reason)

    if (mode === "failure") {
      assert(Cause.isFailReason(reason) && reason.error === "synthetic-failure")
    }

    if (mode === "defect") {
      assert(Cause.isDieReason(reason) && reason.defect === "synthetic-defect")
    }

    if (mode === "interruption") {
      assert(Cause.isInterruptReason(reason))
    }
  }
} finally {
  Pool.prototype.end = end
}

console.log("invocation pool.end completed and closed real connections on each of four exit channels PASS")
