import { Jobs, Run } from "effect-jobs"
import * as Schema from "effect/Schema"

export type Scenario = typeof Scenario.Type
export const Scenario = Schema.Literals(["Email", "Charge", "Export", "Scheduled"])
export const descriptions = {
  Email: "Email receipt · transient failure, then delivery",
  Charge: "Charge card · declined by the provider",
  Export: "Export orders · track batch progress",
  Scheduled: "Schedule export · starts in one minute"
} satisfies Record<Scenario, string>

const identity = { sandbox: Run.Id, key: Run.Id }
export type Launch = typeof Launch.Type
export const Launch = Schema.Struct({ ...identity, scenario: Scenario })

export type Action = typeof Action.Type
export const Action = Schema.Literals(["Pause", "Resume", "Cancel", "Retry", "Reschedule"])
export type Command = typeof Command.Type
export const Command = Schema.Struct({
  ...identity,
  action: Action,
  target: Run.Id,
  revision: Run.Status.fields.revision,
  reason: Schema.Literals(["Investigate", "Release", "Duplicate", "Provider recovered", "Run now"])
})

export type Snapshot = typeof Snapshot.Type
export const Snapshot = Schema.Struct({
  sandbox: Run.Id.pipe(Schema.NullOr),
  runs: Schema.Array(Run.Status),
  detail: Schema.Struct({
    id: Run.Id,
    events: Schema.Array(Run.Event),
    history: Schema.Array(Jobs.Receipt)
  }).pipe(Schema.NullOr)
})

export const matches = (command: Command, receipt: Jobs.Receipt) => {
  const request = receipt.request

  return (
    request.key === command.key &&
    request.action === command.action &&
    request.target === command.target &&
    request.revision === command.revision &&
    request.reason === command.reason &&
    request.actor === `operator:${command.sandbox}` &&
    request.at === null &&
    ((command.action === "Reschedule" && request.delay === 0) ||
      (command.action !== "Reschedule" && request.delay === null)) &&
    !request.failedChildren
  )
}
