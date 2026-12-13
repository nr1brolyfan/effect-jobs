import type { JobDetail, JobHistory, JobRelatedPage } from "@effect-jobs/playground-contracts/Jobs"
import * as stylex from "@stylexjs/stylex"
import type { JobId } from "effect-jobs/JobId"
import type { ReactNode } from "react"
import { Button } from "../../../ui/Primitives.js"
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

export function JobDetailsPage(props: JobDetailsProps) {
  const { job } = props.detail

  return (
    <section aria-label="Job details" {...stylex.props(styles.page)}>
      <header {...stylex.props(styles.header)}>
        <div>
          <h1 {...stylex.props(styles.title)} tabIndex={-1} data-job-details-heading="">
            Job details
          </h1>
          <p {...stylex.props(styles.identity)}>
            {job.catalog.name} · v{job.catalog.version} · {job.jobId}
          </p>
        </div>
        <Button onClick={props.onClose}>Back to jobs</Button>
      </header>
      <div {...stylex.props(styles.layout)}>
        <div key={detailIdentityKey(props.detail)} {...stylex.props(styles.sections)}>
          <div {...stylex.props(styles.column)}>
            <JobOverview detail={props.detail} />
            {props.repairSlot}
            <JobRelatedJobs
              key={evidenceKey(props.detail)}
              detail={props.detail}
              onRelated={props.onRelated}
              read={props.relatedPage}
            />
            <JobScheduling detail={props.detail} now={props.now} />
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
