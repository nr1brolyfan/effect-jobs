import type { JobDetail } from "@effect-jobs/playground-contracts/Jobs"
import * as stylex from "@stylexjs/stylex"
import { Badge, Panel } from "../../../ui/Primitives.js"
import { styles } from "./JobOverview.stylex.js"
import { DetailTime, PropertyGrid, Absent } from "./PropertyGrid.js"
import { styles as propertyStyles } from "./PropertyGrid.stylex.js"

export function JobOverview(props: { readonly detail: JobDetail }) {
  return (
    <Panel aria-label="Job overview" {...stylex.props(styles.panel)}>
      <h2 {...stylex.props(propertyStyles.heading)}>Overview</h2>
      <div {...stylex.props(styles.badges)}>
        <span>
          Execution: <Badge state={props.detail.job.state} />
        </span>
        <span {...stylex.props(styles.label)}>
          Resolution:{" "}
          {props.detail.problem
            ? props.detail.problem.state === "InProgress"
              ? "In progress"
              : props.detail.problem.state
            : "None"}
        </span>
        {props.detail.lineage && (
          <span {...stylex.props(styles.label)}>
            {props.detail.lineage.kind === "CorrectedRedrive" ? "Corrected redrive" : "Plain redrive"}
          </span>
        )}
      </div>
      <PropertyGrid
        items={[
          ...(props.detail.job.state === "Active"
            ? [
                {
                  label: "Lease at last read",
                  value: props.detail.leaseObservation ? (
                    <>
                      {props.detail.leaseObservation.status === "Expired"
                        ? "Expired — awaiting recovery"
                        : "Valid lease — handler progress unknown"}
                      {" · "}
                      <DetailTime value={props.detail.leaseObservation.observedAt} label="Lease observed" />
                    </>
                  ) : (
                    <Absent reason="Lease not observed" />
                  )
                }
              ]
            : []),
          ...(props.detail.problem
            ? [
                {
                  label: "Original effect",
                  value:
                    props.detail.problem.outcomeKnowledge === "KnownFailure" ? "Known failure" : "Unknown"
                }
              ]
            : []),
          {
            label: "Attempts finalized",
            value: `${props.detail.job.finalizedAttempts} / ${props.detail.policy.maxFinalizedAttempts}`
          },
          {
            label: "Stalled recoveries",
            value: `${props.detail.job.stalledCount} / ${props.detail.policy.maxStalledCount}`
          },
          { label: "Lifecycle version", value: props.detail.job.lifecycleVersion },
          {
            label: "Failure code",
            value: props.detail.job.lastFailureCode ?? <Absent />,
            mono: true
          },
          ...(props.detail.lineage
            ? [
                {
                  label: "Root job",
                  value: props.detail.lineage.originalSourceJobId,
                  mono: true
                },
                ...(props.detail.lineage.sourceJobId &&
                props.detail.lineage.sourceJobId !== props.detail.lineage.originalSourceJobId
                  ? [{ label: "Direct source", value: props.detail.lineage.sourceJobId, mono: true }]
                  : [])
              ]
            : [])
        ]}
      />
      {props.detail.job.state === "Active" && (
        <span {...stylex.props(propertyStyles.term)}>
          The handler may be running. Cancellation is unavailable during an active lease.
        </span>
      )}
      {props.detail.problem?.state === "Resolved" && (
        <span {...stylex.props(propertyStyles.term)}>
          This chain is closed. Resolution preserves each job’s execution state.
        </span>
      )}
      {props.detail.problem?.state === "InProgress" && (
        <span {...stylex.props(propertyStyles.term)}>
          A repair is in progress. Inspect its successor under Related jobs.
        </span>
      )}
      {props.detail.eligibility.correctedRedrive.reason === "resolution-conflict" && (
        <span {...stylex.props(propertyStyles.term)}>
          Only the latest job in this chain can be redriven. Check Related jobs.
        </span>
      )}
      {props.detail.eligibility.correctedRedrive.reason === "encrypted-correction-unavailable" && (
        <span {...stylex.props(propertyStyles.term)}>
          This encrypted contract has no authorized correction editor.
        </span>
      )}
      {props.detail.eligibility.correctedRedrive.reason === "unsupported-catalog" && (
        <span {...stylex.props(propertyStyles.term)}>
          The original contract version is unavailable for redrive.
        </span>
      )}
      {props.detail.eligibility.redrive.reason === "invalid-artifact" && (
        <span {...stylex.props(propertyStyles.term)}>
          Plain redrive requires an intact, retained payload.
        </span>
      )}
    </Panel>
  )
}
