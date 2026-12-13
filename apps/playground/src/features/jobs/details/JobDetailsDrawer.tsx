import { Dialog } from "@base-ui/react/dialog"
import * as stylex from "@stylexjs/stylex"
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

function SelectedDrawer(props: JobDetailsProps) {
  const { detail, onClose, onOpenFull, onRelated, payloadSlot, repairSlot } = props

  const [open, setOpen] = useFormAtom(true)

  const leave = (action: () => void) => {
    setOpen(false)
    action()
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          leave(onClose)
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
              (button) => button.dataset.jobId === detail.job.jobId
            ) ?? document.querySelector<HTMLElement>("[data-jobs-focus-fallback]")
          }
        >
          <header {...stylex.props(styles.header)}>
            <Dialog.Title {...stylex.props(styles.title)}>Quick job details</Dialog.Title>
            <Button
              variant="ghost"
              {...stylex.props(styles.close)}
              aria-label="Close job details"
              onClick={() => leave(onClose)}
            >
              <Icon name="close" />
            </Button>
            <Button variant="ghost" onClick={() => leave(onOpenFull)}>
              Open full details
              <span {...stylex.props(styles.arrow)}>
                <Icon name="arrow" size={16} />
              </span>
            </Button>
          </header>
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
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
