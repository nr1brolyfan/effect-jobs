import type { JobDetail, JobHistory, JobRelatedPage } from "@effect-jobs/playground-contracts/Jobs"
import type { Order } from "@effect-jobs/playground-contracts/Storefront"
import * as stylex from "@stylexjs/stylex"
import type { JobId } from "effect-jobs/JobId"
import type { ReactNode } from "react"
import { Button, Icon } from "../../../ui/Primitives.js"
import { jobIcon, jobName } from "../Design.js"
import type { ReadPage } from "./EvidencePage.js"
import { styles } from "./JobDetailsPage.stylex.js"
import { JobMetadata, JobScheduling } from "./JobMetadata.js"
import { JobOverview } from "./JobOverview.js"
import { JobRelatedJobs } from "./JobRelatedJobs.js"
import { JobTimeline } from "./JobTimeline.js"

export interface JobDetailsProps {
  readonly detail: JobDetail
  readonly now: number
  readonly onClose: () => void
  readonly onOpenFull: () => void
  readonly onOrder?: (order: Order) => void
  readonly onRelated: (jobId: JobId) => void
  readonly historyPage?: ReadPage<JobHistory>
  readonly relatedPage?: ReadPage<JobRelatedPage>
  readonly payloadSlot: ReactNode
  readonly repairSlot: ReactNode
}

export const detailIdentityKey = (detail: JobDetail) =>
  JSON.stringify([detail.sandbox.sandboxId, detail.sandbox.generation, detail.job.jobId])

export const evidenceKey = (detail: JobDetail) =>
  `${detail.job.lifecycleVersion}:${detail.problem?.version ?? 0}`

export function JobIdentity(props: { readonly detail: JobDetail; readonly compact?: boolean }) {
  const { job } = props.detail

  return (
    <span {...stylex.props(styles.identity)}>
      <span {...stylex.props(styles.icon)}>
        <Icon name={jobIcon(job.catalog.name)} size={23} />
      </span>
      <span {...stylex.props(styles.identityText)}>
        <span {...stylex.props(styles.name, props.compact && styles.compact)} title={job.catalog.name}>
          {jobName(job.catalog.name)}
          <span {...stylex.props(styles.version)}>v{job.catalog.version}</span>
        </span>
        <code {...stylex.props(styles.id)}>{job.jobId}</code>
      </span>
    </span>
  )
}

export function JobDetailsPage(props: JobDetailsProps) {
  return (
    <section aria-label="Job details" {...stylex.props(styles.page)}>
      <header {...stylex.props(styles.header)}>
        <h1
          {...stylex.props(styles.title)}
          tabIndex={-1}
          data-job-details-heading=""
          aria-label="Job details"
          aria-describedby="job-identity"
        >
          <span id="job-identity">
            <JobIdentity detail={props.detail} />
          </span>
        </h1>
        <Button onClick={props.onClose}>
          <Icon name="back" size={16} /> Back to jobs
        </Button>
      </header>
      <div {...stylex.props(styles.layout)}>
        <div key={detailIdentityKey(props.detail)} {...stylex.props(styles.sections)}>
          <div {...stylex.props(styles.column)}>
            <JobOverview detail={props.detail} onOrder={props.onOrder} />
            {props.repairSlot}
            <JobScheduling detail={props.detail} now={props.now} />
            <JobRelatedJobs
              key={evidenceKey(props.detail)}
              detail={props.detail}
              onRelated={props.onRelated}
              read={props.relatedPage}
            />
          </div>
          <div {...stylex.props(styles.column)}>
            {props.payloadSlot}
            <JobTimeline key={evidenceKey(props.detail)} detail={props.detail} read={props.historyPage} />
          </div>
        </div>
        <aside aria-label="Job metadata" {...stylex.props(styles.metadata)}>
          <JobMetadata detail={props.detail} />
        </aside>
      </div>
    </section>
  )
}
