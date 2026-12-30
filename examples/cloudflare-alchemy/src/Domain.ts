import { Job } from "effect-jobs"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Match from "effect/Match"
import * as Schema from "effect/Schema"

export class AdmissionRejected extends Data.TaggedError("AdmissionRejected")<{}> {}
export class OperationUnconfirmed extends Data.TaggedError("OperationUnconfirmed")<{}> {}

const Identifier = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9-]{1,64}$/))
export type IssueRequest = typeof IssueRequest.Type
export const IssueRequest = Schema.Struct({ invoiceId: Identifier, requestId: Identifier })
export const decodeRequest = Schema.decodeUnknownEffect(IssueRequest, { onExcessProperty: "error" })

export const DeliverInvoice = Job.make("Invoice.Deliver", {
  input: Schema.Struct({ tenantId: Identifier, invoiceId: Identifier }),
  error: Schema.Literals(["Forbidden", "Rejected"])
})

export const Receipt = Schema.Struct({
  invoiceId: Identifier,
  runId: Schema.String.check(Schema.isUUID(4)).pipe(Schema.NullOr)
})

// Local test credentials. A request cannot choose the principal's tenant.
export const admitDevelopment = (authorization: string) =>
  Match.value(authorization).pipe(
    Match.when("Bearer development-alice", () => Effect.succeed("tenant-a")),
    Match.when("Bearer development-bob", () => Effect.succeed("tenant-b")),
    Match.orElse(() => Effect.fail(new AdmissionRejected()))
  )
