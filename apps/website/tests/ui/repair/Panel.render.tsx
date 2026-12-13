import "../../../../playground/src/styles/Jobs.css"
import type { JobRepairCommand, JobResolutionCommand } from "@effect-jobs/playground-contracts/Repairs"
import { useState } from "react"
import { createRoot } from "react-dom/client"
import { CommandStatus } from "../../../../playground/src/features/jobs/CommandStatus.js"
import { JobRepairPanel } from "../../../../playground/src/features/jobs/repair/JobRepairPanel.js"
import * as Fixture from "./Fixture.js"

const commands: (JobRepairCommand | JobResolutionCommand)[] = []
let receipts = 0

function App() {
  const [detail, setDetail] = useState(Fixture.detail)
  const [readOnly, setReadOnly] = useState(false)
  const [pending, setPending] = useState<JobRepairCommand | null>(null)

  Object.assign(window, {
    repairFixture: {
      commands,
      receipts: () => receipts,
      reset: () => {
        setPending(null)
        setReadOnly(false)
        setDetail(Fixture.detail)
        commands.length = 0
        receipts = 0
      },
      revise: () =>
        setDetail((old) => ({
          ...old,
          job: { ...old.job, lifecycleVersion: old.job.lifecycleVersion + 1 }
        })),
      readonly: () => setReadOnly(true),
      missingSource: (tenant: "demo-tenant-a" | undefined) => {
        const { syntheticTenant: _, ...relations } = Fixture.detail.relations

        setDetail({
          ...Fixture.detail,
          payload: { _tag: "Unavailable", reason: "not-stored" },
          relations: tenant === undefined ? relations : { ...relations, syntheticTenant: tenant }
        })
      },
      uncertain: () =>
        setDetail((old) => ({
          ...old,
          problem: old.problem ? { ...old.problem, outcomeKnowledge: "Unknown" } : null
        })),
      encrypted: () =>
        setDetail((old) => ({
          ...old,
          payload:
            old.payload._tag === "Available"
              ? { ...old.payload, encryption: "PrivateDocumentV1" }
              : old.payload,
          eligibility: {
            ...old.eligibility,
            correctedRedrive: {
              enabled: false,
              reason: "encrypted-correction-unavailable"
            }
          }
        }))
    }
  })

  return (
    <>
      <CommandStatus
        detail
        busy={false}
        notice=""
        pending={
          pending
            ? {
                kind: "repair",
                command: pending,
                request: { sandbox: pending.sandbox, requestId: pending.requestId }
              }
            : undefined
        }
        onReceipt={() => {
          receipts++
        }}
      />
      <JobRepairPanel
        detail={detail}
        readOnly={readOnly}
        blocked={pending !== null}
        onSubmit={(command) => {
          commands.push(command)
          setPending(command)
        }}
        onResolve={(command) => {
          commands.push(command)
          setReadOnly(true)
        }}
      />
    </>
  )
}

createRoot(document.getElementById("fixture")!).render(<App />)
