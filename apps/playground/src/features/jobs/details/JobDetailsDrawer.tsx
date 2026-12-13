import { Dialog } from "@base-ui/react/dialog"
import * as stylex from "@stylexjs/stylex"
import type { JobId } from "effect-jobs/JobId"
import type { ReactNode } from "react"
import { Button, Icon } from "../../../ui/Primitives.js"
import { useFormAtom } from "../FormAtoms.js"
import { styles } from "./JobDetailsDrawer.stylex.js"
import { detailIdentityKey, evidenceKey, JobIdentity, type JobDetailsProps } from "./JobDetailsPage.js"
import { JobMetadata, JobScheduling } from "./JobMetadata.js"
import { JobOverview } from "./JobOverview.js"
import { JobRelatedJobs } from "./JobRelatedJobs.js"
import { JobTimeline } from "./JobTimeline.js"

export function JobDetailsDrawer(props: JobDetailsProps) {
  // A selected identity gets its own dialog lifetime, including volatile slots.
  return <SelectedDrawer key={detailIdentityKey(props.detail)} {...props} />
}

export function Drawer(props: {
  readonly jobId: JobId
  readonly open: boolean
  readonly onClose: () => void
  readonly onOpenFull?: () => void
  readonly children: ReactNode
}) {
  return (
    <Dialog.Root
      open={props.open}
      onOpenChange={(next) => {
        if (!next) {
          props.onClose()
        }
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop {...stylex.props(styles.backdrop)} />
        <Dialog.Popup
          {...stylex.props(styles.drawer)}
          // Detail reads and live list renders can replace the original opener
          // before this dialog mounts. Resolve the selected identity on close;
          // a captured activeElement may be BODY or an unrelated control.
          finalFocus={() =>
            Array.from(document.querySelectorAll<HTMLElement>("button[data-job-id]")).find(
              (button) => button.dataset.jobId === props.jobId
            ) ?? document.querySelector<HTMLElement>("[data-jobs-focus-fallback]")
          }
        >
          <header {...stylex.props(styles.header)}>
            <Dialog.Title {...stylex.props(styles.title)}>Quick job details</Dialog.Title>
            <Button
              variant="ghost"
              {...stylex.props(styles.close)}
              aria-label="Close job details"
              onClick={props.onClose}
            >
              <Icon name="close" />
            </Button>
            {props.onOpenFull && (
              <Button variant="ghost" onClick={props.onOpenFull}>
                Open full details
                <span {...stylex.props(styles.arrow)}>
                  <Icon name="arrow" size={16} />
                </span>
              </Button>
            )}
          </header>
          {props.children}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

function SelectedDrawer(props: JobDetailsProps) {
  const { detail, onClose, onOpenFull, onRelated, payloadSlot, repairSlot } = props
  const [open, setOpen] = useFormAtom(true)

  const leave = (action: () => void) => {
    setOpen(false)
    action()
  }

  return (
    <Drawer
      jobId={detail.job.jobId}
      open={open}
      onClose={() => leave(onClose)}
      onOpenFull={() => leave(onOpenFull)}
    >
      <Dialog.Description {...stylex.props(styles.identity)}>
        <JobIdentity detail={detail} compact />
      </Dialog.Description>
      {open && (
        <div {...stylex.props(styles.content)}>
          <JobOverview
            detail={detail}
            onOrder={props.onOrder && ((order) => leave(() => props.onOrder?.(order)))}
          />
          {repairSlot}
          {payloadSlot}
          <JobScheduling detail={detail} now={props.now} />
          <JobTimeline key={`timeline:${evidenceKey(detail)}`} detail={detail} read={props.historyPage} />
          <JobRelatedJobs
            key={`related:${evidenceKey(detail)}`}
            detail={detail}
            read={props.relatedPage}
            onRelated={(jobId) => leave(() => onRelated(jobId))}
          />
          <JobMetadata detail={detail} />
        </div>
      )}
    </Drawer>
  )
}
