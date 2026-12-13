# Encrypted payload first-stage experiment

This experiment changes no production code. `EncryptedPayload.ts` is a concrete
typed candidate API against the workspace version of Effect, not a package export.
`EncryptedPayload.test.ts` distinguishes native Schema behavior, encoded-side
projection, the current library boundary, and a test-only proposed retry adapter.

Run from the repository root with pinned Node 24.15.0 / Bun 1.4.2:

```sh
bun install --frozen-lockfile
bun install --frozen-lockfile --cwd tests/postgresql
bun install --frozen-lockfile --cwd tests/qualification/d6-pg
bun run check
bun run effect-tsgo vp lint --deny-warnings tests/poc
bun run vp fmt --check tests/poc
bun run vp test run --root tests/poc EncryptedPayload.test.ts
```

The workspace project excludes `tests/poc/**`. Setting the test root to this
directory runs the experiment separately from the supported API suites.

## Verified candidate contract

```ts
interface EncryptionCodec<Encoded, Envelope extends Schema.Codec<unknown>, RE, RD> {
  readonly envelope: Envelope
  readonly seal: (
    value: Encoded
  ) => Effect.Effect<Envelope["Type"], ProtectionFailure, RE>
  readonly open: (
    value: Envelope["Type"]
  ) => Effect.Effect<Encoded, ProtectionFailure, RD>
}

encrypted({ schema: Document, codec: ReceiptCodec })
// Schema.Codec<Document["Type"], Envelope["Encoded"],
//   Document["DecodingServices"] | RD,
//   Document["EncodingServices"] | RE>
```

The initial envelope contract is a service-free identity JSON schema with an own
`fingerprint`. Domain schemas may themselves transform: the fixture's numeric
amount encodes to a string before seal; open returns that string before domain
decode and validation. The codec produces the app-owned fingerprint in its
envelope; the queue compares the envelope's validated fingerprint, never the
encryption nonce. Fixture Layers provide independent ReceiptKeys and PersonalKeys.
Service lookup occurs inside seal/open Effects. Import and Job.make do not read
keys or start work. The native transformation combines both schema requirements
and the codec's separately inferred encoding/decoding requirements.

The token map is **stub encryption**. The HMAC uses a synthetic fixture key and
canonical encoded content. Random opaque tokens, app key identifiers, stable HMAC
keys, and separate per-field stores demonstrate control flow and rotation without
claiming encryption, authentication, KMS, context binding or security qualification.
The fixture has no secrets from an environment or external provider. Production
apps must authenticate envelopes, authorize key selection, preserve old keys,
and maintain fingerprint semantics for retained jobs. Equal encoded content is
not a general promise of domain equivalence for every custom schema transform.

## Observed versus desired

| Case                                                                 | Observed experiment                                                                                                                               | Production status / desired behavior                                              |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Domain Type / encoded envelope / services                            | Type assertions and negative controls pass                                                                                                        | Candidate contract is implementable with native Schema                            |
| Valid envelope                                                       | Native decode returns validated domain fields; existing registry/worker unmarked control calls handler once and completes                         | Protected transform remains unsupported in the current standard codec             |
| Malformed envelope, tampered token, wrong key, invalid opened domain | Native rejects; existing worker controls isolate before handler                                                                                   | Preserve permanent artifact isolation                                             |
| Transient key outage                                                 | Native SchemaError retains private issue identity; standard decoder erases it as invalid-schema; worker isolates and increments finalizedAttempts | Requires owner decision below                                                     |
| Keys return after isolation                                          | Expired recovery finds nothing; claim is Empty; handler remains uncalled                                                                          | Current behavior cannot recover this outage                                       |
| Random tokens / encryption key rotation                              | Encoded-side protected projection is identical for equal content; changed amount changes projection; old key remains readable                     | App-owned fingerprint contract; actual DB duplicate handling is not tested here   |
| Independent fields                                                   | Both services are required; swapped envelopes fail in the independent stub stores                                                                 | No general cross-field substitution/AAD guarantee                                 |
| Outer struct / nesting / optional / array / discriminated union      | Native round trip and direct encoded-side project pass, including public union branch                                                             | End-to-end standard codec support still needs implementation                      |
| Encrypted within encrypted                                           | Prototype rejects construction explicitly                                                                                                         | Keep rejection in v1; production AST annotation copying still needs qualification |
| Proposed transient Retry, maxFinalizedAttempts=3                     | Existing lifecycle schedules fixed-delay retry, consumes one finalized attempt; restored keys allow completion on second attempt                  | Test-only decoder adapter, pending approval                                       |
| Proposed transient Retry, maxFinalizedAttempts=1                     | Existing lifecycle ends Dead immediately, no re-claim                                                                                             | Finite attempts, no unlimited retry promise                                       |

The current standard `prepareProjection` rejects protected markers crossing a
transformation before any encryption. Therefore the lifecycle controls deliberately
use an **unmarked** native schema to reach the current decoder. They do not pretend
to qualify encrypted protection end to end. Direct encoded-side `project` proves
a useful building block only; blindly relaxing prepareProjection would also leave
the decoded preprojection / union mapping problem unresolved.
