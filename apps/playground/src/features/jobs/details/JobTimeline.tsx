import type { JobDetail, JobHistory } from "@effect-jobs/playground-contracts/Jobs"
import * as stylex from "@stylexjs/stylex"
import { Match } from "effect"
import { Panel, Badge } from "../../../ui/Primitives.js"
import { useEvidencePage, type ReadPage } from "./EvidencePage.js"
import { styles } from "./JobTimeline.stylex.js"
import { PropertyGrid, Absent, DetailTime } from "./PropertyGrid.js"
import { styles as propertyStyles } from "./PropertyGrid.stylex.js"

export function JobTimeline(props: {
  readonly detail: JobDetail
  readonly read: ReadPage<JobHistory> | undefined
}) {
  const { page, controls } = useEvidencePage(props.detail.history, props.read, "retained facts")

  return (
    <Panel aria-label="Retained evidence" {...stylex.props(styles.panel)}>
      <h2 {...stylex.props(propertyStyles.heading)}>Execution timeline</h2>
      <span {...stylex.props(styles.empty)}>
        Retained events only. A snapshot describes the latest state, not every attempt.
      </span>
      <PropertyGrid
        items={[
          {
            label: "Provider invocations",
            value: props.detail.provider?.invocations ?? <Absent reason="Provider evidence unavailable" />
          },
          {
            label: "Provider accepted",
            value: props.detail.provider ? (
              props.detail.provider.accepted ? (
                "Yes"
              ) : (
                "No"
              )
            ) : (
              <Absent reason="Provider evidence unavailable" />
            )
          },
          {
            label: "Handler result",
            value: <Absent reason="Handler result is not stored" />
          }
        ]}
      />
      {page.items.length === 0 && <span {...stylex.props(styles.empty)}>No retained facts</span>}
      {/* Preserve each server-ordered resolution fact: the DTO has no audit key. */}
      <ol {...stylex.props(styles.list)} aria-label="Recorded events">
        {page.items.map((item, index) =>
          Match.value(item).pipe(
            Match.tag("Snapshot", (item) => (
              <li
                key={`snapshot:${item.job.jobId}:${item.job.lifecycleVersion}`}
                {...stylex.props(styles.fact)}
              >
                <div {...stylex.props(styles.factHeader)}>
                  <strong>Snapshot</strong>
                  <Badge state={item.job.state} />
                </div>
                <PropertyGrid
                  items={[
                    {
                      label: "Observed",
                      value: <DetailTime value={item.observedAt} label="Snapshot observed" />
                    }
                  ]}
                />
              </li>
            )),
            Match.tag("Operator", (item) => (
              <li key={`operator:${item.requestId}:${item.action}`} {...stylex.props(styles.fact)}>
                <strong>Operator · {item.action}</strong>
                <PropertyGrid
                  items={[
                    { label: "Source", value: item.sourceJobId, mono: true },
                    {
                      label: "Successor",
                      value: item.resultJobId ?? <Absent reason="No successor" />,
                      mono: true
                    },
                    { label: "Request", value: item.requestId, mono: true },
                    {
                      label: "Committed",
                      value: <DetailTime value={item.observedAt} label="Operator action committed" />
                    }
                  ]}
                />
              </li>
            )),
            Match.tag("Resolution", (item) => (
              <li key={`resolution-position:${index}`} {...stylex.props(styles.fact)}>
                <strong>Resolution · {item.state === "InProgress" ? "In progress" : item.state}</strong>
                <PropertyGrid
                  items={[
                    { label: "Kind", value: item.kind },
                    { label: "Root job", value: item.rootJobId, mono: true },
                    {
                      label: "Reason",
                      value: item.reason ?? <Absent reason="No reason retained" />
                    },
                    {
                      label: "Recorded",
                      value: <DetailTime value={item.observedAt} label="Resolution recorded" />
                    }
                  ]}
                />
              </li>
            )),
            Match.exhaustive
          )
        )}
      </ol>
      {controls}
    </Panel>
  )
}
