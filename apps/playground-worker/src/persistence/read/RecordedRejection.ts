import { RejectionCode } from "@effect-jobs/playground-contracts/ScenarioFailures"

// Only application constants, never row values or request input. Keep the
// SQL evidence predicate aligned with hasRecordedRejection at repair admission.
const codes = RejectionCode.literals.map((value) => `'${value.replaceAll("'", "''")}'`).join(",")
export const recordedRejection = `j.state='Dead' AND j.last_failure_code IN (${codes}) AND NOT l.accepted AND l.invocations>0`
