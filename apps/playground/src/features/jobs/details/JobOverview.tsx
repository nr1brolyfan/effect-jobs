import type { JobDetail } from "@effect-jobs/playground-contracts/Jobs"
import { reasons } from "@effect-jobs/playground-contracts/ScenarioFailures"
import * as Storefront from "@effect-jobs/playground-contracts/Storefront"
import * as stylex from "@stylexjs/stylex"
import { Badge, Icon, Panel } from "../../../ui/Primitives.js"
import * as Section from "./DetailSection.js"
import { styles } from "./JobOverview.stylex.js"
import { DetailTime, PropertyGrid, Absent } from "./PropertyGrid.js"
import { styles as propertyStyles } from "./PropertyGrid.stylex.js"

const resolutionIcons = { Open: "open", InProgress: "activity", Resolved: "resolved" } as const

export function JobOverview(props: {
  readonly detail: JobDetail
  readonly onOrder?: ((order: Storefront.Order) => void) | undefined
}) {
  const { job, problem, lineage, policy, leaseObservation, relations } = props.detail
  const failure = job.lastFailureCode && reasons.get(job.lastFailureCode)
  const order = relations.syntheticOrderId

  const purchase = Storefront.purchases.find(
    (entry) =>
      entry.identity.order === order &&
      entry.identity.actor === relations.syntheticActor &&
      entry.identity.tenant === relations.syntheticTenant
  )

  return (
    <Panel aria-label="Job overview" {...stylex.props(propertyStyles.panel)}>
      <Section.Heading icon="grid" title="Overview">
        <Badge state={job.state} />
      </Section.Heading>
      <Section.Metrics
        items={[
          { label: "Attempts finalized", value: job.finalizedAttempts, limit: policy.maxFinalizedAttempts },
          { label: "Stalled recoveries", value: job.stalledCount, limit: policy.maxStalledCount },
          { label: "Lifecycle version", value: job.lifecycleVersion }
        ]}
      />
      {order && (
        <div {...stylex.props(styles.purchase)}>
          {purchase && (
            <>
              <strong {...stylex.props(styles.store)}>{purchase.identity.tenant.replaceAll("-", " ")}</strong>
              <span>
                {purchase.item} · {purchase.total}
              </span>
            </>
          )}
          <div {...stylex.props(styles.references)}>
            {props.onOrder ? (
              <button
                type="button"
                {...stylex.props(styles.orderLink)}
                aria-label={`View all jobs for order ${order}`}
                onClick={() => props.onOrder?.(order)}
              >
                <span {...stylex.props(styles.reference)}>{order}</span>
                View jobs <Icon name="arrow" size={14} />
              </button>
            ) : (
              <span {...stylex.props(styles.reference)}>{order}</span>
            )}
            {relations.syntheticActor && (
              <span>
                Customer <span {...stylex.props(styles.reference)}>{relations.syntheticActor}</span>
              </span>
            )}
          </div>
        </div>
      )}
      {job.lastFailureCode && (
        <div {...stylex.props(styles.failure, job.state === "Dead" && styles.dead)}>
          <Icon name="alert" size={16} />
          <span>Last failure</span>
          <code {...stylex.props(styles.code)}>{job.lastFailureCode}</code>
          {failure && <span {...stylex.props(styles.explanation)}>{failure.explanation}</span>}
        </div>
      )}
      {problem && (
        <PropertyGrid
          items={[
            {
              label: "Resolution",
              value: (
                <span {...stylex.props(styles.status, styles[problem.state])}>
                  <Icon name={resolutionIcons[problem.state]} size={16} />
                  {problem.state === "InProgress" ? "In progress" : problem.state}
                </span>
              )
            },
            {
              label: "Original effect",
              value: problem.outcomeKnowledge === "KnownFailure" ? "Known failure" : "Unknown"
            }
          ]}
        />
      )}
      {lineage && (
        <PropertyGrid
          items={[
            {
              label: "Origin",
              value:
                lineage.kind === "CorrectedRedrive"
                  ? "Redrive with corrected payload"
                  : "Redrive with original payload"
            },
            {
              label: "Direct source",
              value: lineage.sourceJobId ?? `${lineage.originalSourceJobId} · Not retained`,
              mono: true
            },
            ...(problem && problem.rootJobId !== lineage.originalSourceJobId
              ? [{ label: "Root job", value: problem.rootJobId, mono: true }]
              : [])
          ]}
        />
      )}
      {job.state === "Active" && (
        <>
          <PropertyGrid
            items={[
              {
                label: "Lease at last read",
                value: leaseObservation ? (
                  <>
                    {leaseObservation.status === "Expired"
                      ? "Expired — awaiting recovery"
                      : "Valid lease — handler progress unknown"}
                    <div>
                      <DetailTime value={leaseObservation.observedAt} label="Lease observed" />
                    </div>
                  </>
                ) : (
                  <Absent reason="Lease not observed" />
                )
              }
            ]}
          />
          <span {...stylex.props(propertyStyles.term)}>
            The handler may be running. Cancellation is unavailable during an active lease.
          </span>
        </>
      )}
      {problem?.state === "Resolved" && (
        <span {...stylex.props(propertyStyles.term)}>
          This chain is closed. Resolution preserves each job’s execution state.
        </span>
      )}
      {problem?.state === "InProgress" && (
        <span {...stylex.props(propertyStyles.term)}>
          {problem.activeSuccessorJobId === job.jobId
            ? "This job is the latest redrive in the repair chain."
            : "A repair is in progress. See the latest redrive under Related jobs."}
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
