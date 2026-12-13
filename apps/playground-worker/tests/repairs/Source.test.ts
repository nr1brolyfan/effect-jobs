import { Cause, Effect, Exit, Result } from "effect"
import * as Codec from "effect-jobs/JobPayloadCodec"
import { describe, expect, it } from "vitest"
import * as Source from "../../src/persistence/commands/RepairSource.js"
import * as Definitions from "../../src/scenarios/Definitions.js"
import { definitions, runPromiseExit, runPromise } from "../scenarios/Setup.js"
import * as Fixture from "./Fixtures.js"

describe("complete immutable repair admission", () => {
  it("canonicalizes key order and finite fractional JSON", () => {
    expect(Result.getOrThrow(Source.canonicalJson({ z: 1.5, a: [true, null, -0] }))).toBe(
      '{"a":[true,null,0],"z":1.5}'
    )

    expect(Source.canonicalJson({ b: 2, a: 1 })).toEqual(Source.canonicalJson({ a: 1, b: 2 }))
  })

  it("rejects cycles, depth, size, invalid Unicode, exotic properties and containers without invoking getters", () => {
    const cycle: { self?: unknown } = {}
    cycle.self = cycle
    let deep: unknown = null

    for (let i = 0; i < 34; i++) {
      deep = [deep]
    }

    let invoked = false

    const accessor = Object.defineProperty({}, "secret", {
      enumerable: true,
      get: () => {
        invoked = true

        return "private"
      }
    })

    const hidden = Object.defineProperty({}, "hidden", { value: "private" })
    const sparse: unknown[] = []
    sparse.length = 2

    for (const bad of [
      cycle,
      deep,
      "x".repeat(65537),
      "\ud800",
      Number.NaN,
      Infinity,
      new Date(),
      sparse,
      accessor,
      hidden,
      { [Symbol("symbol")]: 1 }
    ]) {
      expect(Result.isFailure(Source.canonicalJson(bad))).toBe(true)
    }

    expect(invoked).toBe(false)
  })

  it("keeps recoverable validation typed and allocates traversal state per execution", async () => {
    const hostile = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error("foreign trap")
        }
      }
    )

    expect(Result.isFailure(Source.canonicalJson(hostile))).toBe(true)

    for (const value of [hostile, { value: Number.NaN }, "x".repeat(131073)]) {
      const exit = await runPromiseExit(Source.digestJson(value))
      expect(Exit.isFailure(exit)).toBe(true)

      if (Exit.isFailure(exit)) {
        expect(exit.cause.reasons).toHaveLength(1)
        const reason = exit.cause.reasons[0]!
        expect(Cause.isFailReason(reason)).toBe(true)

        if (Cause.isFailReason(reason)) {
          expect(reason.error.reason).toBe("invalid-input")
        }
      }
    }

    const foreignCommand = new Proxy(Fixture.command, {
      has: () => {
        throw new Error("foreign command trap")
      }
    })

    const commandExit = await runPromiseExit(Source.commandDigest(foreignCommand))
    expect(Exit.isFailure(commandExit)).toBe(true)

    if (Exit.isFailure(commandExit)) {
      expect(commandExit.cause.reasons).toHaveLength(1)
      const reason = commandExit.cause.reasons[0]!
      expect(Cause.isFailReason(reason)).toBe(true)

      if (Cause.isFailReason(reason)) {
        expect(reason.error.reason).toBe("invalid-input")
      }
    }

    const input = { value: 1 }
    const digest = Source.digestJson(input)
    input.value = 2
    const expected = await runPromise(Source.digestJson({ value: 2 }))

    expect(await runPromise(Effect.all([digest, digest], { concurrency: "unbounded" }))).toEqual([
      expected,
      expected
    ])

    const invalidArtifact = await runPromiseExit(Source.artifact({ format_version: 2 }))
    expect(Exit.isFailure(invalidArtifact)).toBe(true)
    const bytes = new Uint8Array([1, 2])

    const artifact = await runPromise(
      Source.artifact({ format_version: 1, payload: bytes, projection: bytes })
    )

    bytes.fill(9)
    expect(artifact.payloadBytes).toEqual(new Uint8Array([1, 2]))
    expect(artifact.semanticProjectionBytes).toEqual(new Uint8Array([1, 2]))
  })

  it("binds every admission field and canonical replacement content", async () => {
    const baseline = await runPromise(Source.commandDigest(Fixture.command))
    expect(baseline).toMatch(/^[a-f0-9]{64}$/u)

    for (const delta of [
      { reason: "Other reason" },
      { expectedResolutionVersion: 1 },
      { expectedLifecycleVersion: 3 },
      { jobId: Fixture.successorId },
      { investigation: { _tag: "AcceptDuplicateRisk" as const, reason: "Investigated" } },
      { action: "redrive" as const },
      { payload: { ...Fixture.payload, behavior: "retry-then-success" } }
    ]) {
      expect(await runPromise(Source.digestJson({ ...Fixture.command, ...delta }))).not.toBe(baseline)
    }

    const identity = await runPromise(Source.producerIdentity(Fixture.command))
    expect(identity.operation).toBe("playground.repair")
    expect(identity.slot).toBe("replacement")
    expect(identity.operationId).toHaveLength(64)
  })
})

describe("server source authority and validation", () => {
  it("requires exact durable ledger evidence; KnownFailure assertions alone fail", async () => {
    expect(Source.knownFailure(Fixture.sourceRow)).toBe(true)

    for (const delta of [
      { accepted: true },
      { accepted: null },
      { invocations: null },
      { state: "Isolated" },
      { last_failure_code: "recovery_exhausted" }
    ]) {
      const row = { ...Fixture.sourceRow, ...delta }
      expect(Source.knownFailure(row)).toBe(false)

      expect(Exit.isFailure(await runPromise(Effect.exit(Source.investigate(row, Fixture.command))))).toBe(
        true
      )
    }

    expect(
      await runPromise(
        Source.investigate(
          { ...Fixture.sourceRow, state: "Isolated" },
          {
            ...Fixture.command,
            expectedState: "Isolated",
            investigation: { _tag: "AcceptDuplicateRisk", reason: "Investigated" }
          }
        )
      )
    ).toBe("Unknown")
  })

  it("validates replacement, fixed scope and invariants and recomputes paths", async () => {
    await runPromise(
      Effect.gen(function* () {
        const encoded = yield* Codec.encodeJobPayload(Definitions.Payload, Fixture.payload)

        const row = {
          ...Fixture.sourceRow,
          format_version: 1,
          payload: encoded.payloadBytes,
          projection: encoded.semanticProjectionBytes
        }

        const before = new Uint8Array(encoded.payloadBytes)

        const prepared = yield* Source.replacement(row, Fixture.ref, {
          ...Fixture.payload,
          behavior: "success"
        })

        expect(prepared.changes).toEqual([{ kind: "Changed", path: "/behavior" }])
        expect(encoded.payloadBytes).toEqual(before)

        expect(
          Exit.isFailure(yield* Effect.exit(Source.replacement(row, Fixture.ref, Fixture.payload)))
        ).toBe(true)

        for (const delta of [
          { actor: "other" },
          { order: "demo-order-b" },
          { tenant: "demo-tenant-b" },
          { sandbox: { ...Fixture.ref, generation: 2 } },
          { policy: {} },
          { behavior: "arbitrary" }
        ]) {
          expect(
            Exit.isFailure(
              yield* Effect.exit(Source.replacement(row, Fixture.ref, { ...Fixture.payload, ...delta }))
            )
          ).toBe(true)
        }

        const corrupt = { ...row, projection: new TextEncoder().encode("{}") }
        expect((yield* Source.replacement(corrupt, Fixture.ref, Fixture.payload)).changes).toBeNull()

        expect(
          Exit.isFailure(
            yield* Effect.exit(
              Source.replacement(
                {
                  ...corrupt,
                  relations: {
                    syntheticActor: Fixture.payload.actor,
                    syntheticOrderId: Fixture.payload.order
                  }
                },
                Fixture.ref,
                Fixture.payload
              )
            )
          )
        ).toBe(true)

        expect(
          Exit.isFailure(
            yield* Effect.exit(
              Source.replacement(
                {
                  ...row,
                  queue: definitions.catalogFor(definitions.PrivateDataExport).queue,
                  kind: definitions.catalogFor(definitions.PrivateDataExport).name,
                  version: definitions.catalogFor(definitions.PrivateDataExport).version
                },
                Fixture.ref,
                Fixture.payload
              )
            )
          )
        ).toBe(true)
      })
    )
  })
})
