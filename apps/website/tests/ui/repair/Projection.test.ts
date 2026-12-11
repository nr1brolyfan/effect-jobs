import { definitions } from "../../../../playground-worker/tests/scenarios/Setup.js"
import { describe, expect, it } from "vitest"
import { Effect, Schema } from "effect"
import * as Codec from "effect-jobs/JobPayloadCodec"
import { PersistedJobPolicy } from "effect-jobs/JobPolicy"
import * as Definitions from "../../../../playground-worker/src/scenarios/Definitions.js"
import { keysLayer } from "../../../../playground-worker/src/scenarios/PrivateDocument.js"
import * as Projection from "../../../../playground-worker/src/server/read/JobDetailsProjection.js"
import * as Read from "../../../../playground-worker/src/server/read/PostgreSqlRead.js"
import * as Cursor from "../../../../playground-worker/src/server/read/CursorCodec.js"
import * as Diff from "../../../../playground/src/features/jobs/repair/PayloadDiff.js"
import * as Fixture from "../../../../playground-worker/tests/repairs/Fixtures.js"

describe("truthful allowlisted detail projection", () => {
  it("validates canonical unencrypted wire and rejects foreign/corrupt bytes", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const encoded = yield* Codec.encodeJobPayload(
          Definitions.Payload,
          Fixture.payload
        )
        const row = {
          format_version: 1,
          payload: encoded.payloadBytes,
          projection: encoded.semanticProjectionBytes
        }
        expect(yield* Projection.payload(Fixture.detail, row, definitions)).toMatchObject(
          {
            _tag: "Available",
            encryption: "None",
            validation: "Valid"
          }
        )
        expect(
          yield* Projection.payload(
            Fixture.detail,
            {
              ...row,
              projection: new TextEncoder().encode("{}")
            },
            definitions
          )
        ).toEqual({ _tag: "Unavailable", reason: "invalid-artifact" })
        expect(
          yield* Projection.payload(
            { ...Fixture.detail, sandbox: { ...Fixture.ref, generation: 2 } },
            row,
            definitions
          )
        ).toEqual({ _tag: "Unavailable", reason: "invalid-artifact" })
        expect(
          yield* Projection.payload(Fixture.detail, { payload: null }, definitions)
        ).toEqual({
          _tag: "Unavailable",
          reason: "not-stored"
        })
      })
    )
  })
  it("returns only schema-valid ciphertext envelope without requiring/using keys or plaintext", async () => {
    const encoded = await Effect.runPromise(
      Codec.encodeJobPayload(definitions.ExportPayload, {
        ...Fixture.payload,
        document: {
          subject: Fixture.payload.actor,
          tenant: Fixture.payload.tenant,
          note: "private-synthetic-note"
        }
      }).pipe(Effect.provide(keysLayer))
    )
    const detail = {
      ...Fixture.detail,
      job: {
        ...Fixture.detail.job,
        catalog: definitions.catalogFor(definitions.PrivateDataExport)
      }
    }
    // If wire validation accidentally invokes decryption, the missing key service
    // fails this test. The wire is the ACTUAL encrypted codec output above.
    const result = await Effect.runPromise(
      Projection.payload(
        detail,
        {
          format_version: 1,
          payload: encoded.payloadBytes,
          projection: encoded.semanticProjectionBytes
        },
        definitions
      )
    )
    expect(result).toMatchObject({ _tag: "Available", encryption: "PrivateDocumentV1" })
    expect(JSON.stringify(result)).not.toContain("private-synthetic-note")
    expect(
      Projection.eligibility(detail, Fixture.detail.problem, result, definitions)
        .correctedRedrive.reason
    ).toBe("encrypted-correction-unavailable")
  })
  it.each([42, null])(
    "maps persisted creation time %s and only retained execution facts",
    async (createdAt) => {
      const snapshot = Fixture.detail
      const service = await Effect.runPromise(
        Read.make({
          schema: "repair_test",
          jobsTable: "jobs",
          sandboxesTable: "sandboxes",
          associationsTable: "sandbox_jobs"
        }).pipe(
          Effect.provideService(Definitions.Definitions, definitions),
          Effect.provideService(Cursor.CursorCodec, {
            encode: () => Effect.die("Unexpected cursor encoding"),
            decode: () => Effect.die("Unexpected cursor decoding")
          }),
          Effect.provideService(Read.ReadDatabase, {
            execute: () =>
              Effect.succeed([
                {
                  status: "ok",
                  detail: {
                    sandbox: snapshot.sandbox,
                    job: snapshot.job,
                    createdAt,
                    producer: snapshot.producer,
                    policy: Schema.encodeSync(PersistedJobPolicy)(snapshot.policy),
                    relations: snapshot.relations,
                    leaseObservation: null
                  },
                  problem: null,
                  provider: null,
                  lineage: null,
                  format_version: null,
                  payload: null,
                  projection: null,
                  related: [],
                  history: []
                }
              ])
          })
        )
      )
      const projected = await Effect.runPromise(
        service.detail(
          {
            sandbox: {
              ref: Fixture.ref,
              expiresAt: 100000,
              capabilities: {
                runScenario: false,
                resetSandbox: false,
                retryJob: false,
                cancelJob: false,
                redriveJob: false
              }
            }
          },
          { sandbox: Fixture.ref, jobId: Fixture.sourceId }
        )
      )
      expect(projected.createdAt).toBe(createdAt)
      expect(projected.result).toEqual({ _tag: "Unavailable", reason: "not-stored" })
      expect(projected.history).toEqual({
        coverage: "RetainedFacts",
        attempts: null,
        items: [],
        nextCursor: null
      })
    }
  )
  it("keeps encrypted correction unavailable when the original envelope is absent", () => {
    const detail = {
      job: {
        ...Fixture.detail.job,
        catalog: definitions.catalogFor(definitions.PrivateDataExport)
      }
    }
    expect(
      Projection.eligibility(
        detail,
        Fixture.detail.problem,
        {
          _tag: "Unavailable",
          reason: "not-stored"
        },
        definitions
      ).correctedRedrive.reason
    ).toBe("encrypted-correction-unavailable")
  })
})
describe("repair editor boundary", () => {
  it("shows Added/Removed/Changed JSON pointers without values", () => {
    expect(
      Diff.diff({ "a/b": 1, remove: true }, { "a/b": 2, add: "private-value" })
    ).toEqual([
      { kind: "Changed", path: "/a~1b" },
      { kind: "Added", path: "/add" },
      { kind: "Removed", path: "/remove" }
    ])
    expect(JSON.stringify(Diff.diff({}, { secret: "private-value" }))).not.toContain(
      "private-value"
    )
  })
  it("requires bounded nonblank reason and validates full synthetic replacement", () => {
    for (const bad of ["", "  ", "x".repeat(513), "a\0b", "\ud800", "😀".repeat(300)]) {
      expect(Diff.validReason(bad)).toBe(false)
    }
    expect(Diff.validReason("Investigated synthetic failure")).toBe(true)
    expect(
      Diff.parseReplacement(
        Fixture.detail,
        JSON.stringify({ ...Fixture.payload, behavior: "success" })
      )
    ).toMatchObject({ valid: true, changes: [{ kind: "Changed", path: "/behavior" }] })
    for (const bad of [
      "{",
      JSON.stringify({ ...Fixture.payload, tenant: "demo-tenant-b" }),
      JSON.stringify({ ...Fixture.payload, policy: {} }),
      " ".repeat(65537)
    ]) {
      expect(Diff.parseReplacement(Fixture.detail, bad).valid).toBe(false)
    }
  })
})
