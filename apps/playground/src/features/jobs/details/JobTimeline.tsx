import type { JobDetail, JobHistory, JobHistoryItem } from "@effect-jobs/playground-contracts/Jobs"
import * as stylex from "@stylexjs/stylex"
import { Match } from "effect"
import { Badge, Icon, Panel } from "../../../ui/Primitives.js"
import { useFormAtom } from "../FormAtoms.js"
import * as Section from "./DetailSection.js"
import { useEvidencePage, type ReadPage } from "./EvidencePage.js"
import { styles } from "./JobTimeline.stylex.js"
import { Absent, DetailTime, PropertyGrid, type Property } from "./PropertyGrid.js"
import { styles as propertyStyles } from "./PropertyGrid.stylex.js"

const actions = {
  "retry-now": "Retry made eligible",
  cancel: "Job cancelled",
  redrive: "Redrive with original payload",
  "corrected-redrive": "Redrive with corrected payload"
}

const problemStates = {
  Open: "Problem open",
  InProgress: "Repair in progress",
  Resolved: "Problem resolved"
}

const resolutions = {
  SuccessorCompleted: "Successor completed",
  OperatorReconciled: "Effect reconciled by operator",
  ManualClose: "Closed manually",
  Reopened: "Problem reopened"
}

function Identifiers(props: { readonly items: readonly Property[] }) {
  const [expanded, setExpanded] = useFormAtom(false)

  return (
    <>
      <button
        type="button"
        {...stylex.props(styles.toggle)}
        onClick={() => setExpanded(!expanded)}
        aria-expanded={expanded}
      >
        {expanded ? "Hide identifiers" : "Show identifiers"}
        <Icon name={expanded ? "down" : "chevron"} size={14} />
      </button>
      {expanded && <PropertyGrid items={props.items} />}
    </>
  )
}

function Event(props: { readonly item: JobHistoryItem; readonly last: boolean }) {
  const { item } = props

  const event = Match.value(item).pipe(
    Match.tag("Snapshot", (fact) => ({
      icon: "activity" as const,
      label: "Snapshot observed",
      title: (
        <>
          <strong>Snapshot</strong>
          <Badge state={fact.job.state} />
        </>
      ),
      body: null
    })),
    Match.tag("Operator", (fact) => ({
      icon: "settings" as const,
      label: "Operator action committed",
      title: <strong>{actions[fact.action]}</strong>,
      body: (
        <Identifiers
          items={[
            { label: "Source", value: fact.sourceJobId, mono: true },
            ...(fact.resultJobId === fact.sourceJobId
              ? []
              : [{ label: "Successor", value: fact.resultJobId, mono: true }]),
            { label: "Request", value: fact.requestId, mono: true }
          ]}
        />
      )
    })),
    Match.tag("Resolution", (fact) => ({
      icon: fact.state === "Resolved" ? ("resolved" as const) : ("open" as const),
      label: "Resolution recorded",
      title: <strong>{problemStates[fact.state]}</strong>,
      body: (
        <>
          <span {...stylex.props(styles.reason)}>
            {resolutions[fact.kind]}
            {fact.reason && ` · ${fact.reason}`}
          </span>
          <Identifiers items={[{ label: "Root job", value: fact.rootJobId, mono: true }]} />
        </>
      )
    })),
    Match.exhaustive
  )

  return (
    <li {...stylex.props(styles.fact)}>
      {!props.last && <span aria-hidden="true" {...stylex.props(styles.connector)} />}
      <span {...stylex.props(styles.marker, styles[item._tag])}>
        <Icon name={event.icon} size={16} />
      </span>
      <div {...stylex.props(styles.content)}>
        <div {...stylex.props(styles.header)}>
          <div {...stylex.props(styles.title)}>{event.title}</div>
          <DetailTime value={item.observedAt} label={event.label} />
        </div>
        {event.body}
      </div>
    </li>
  )
}

export function JobTimeline(props: {
  readonly detail: JobDetail
  readonly read: ReadPage<JobHistory> | undefined
}) {
  const { page, controls } = useEvidencePage(props.detail.history, props.read, "retained facts")
  const provider = props.detail.provider

  return (
    <Panel aria-label="Retained evidence" {...stylex.props(propertyStyles.panel)}>
      <Section.Heading icon="history" title="Execution timeline">
        <span {...stylex.props(styles.order)}>
          <Icon name="olderFirst" size={15} /> Oldest first
        </span>
      </Section.Heading>
      <Section.Metrics
        items={[
          {
            label: "Provider calls",
            value: provider?.invocations ?? <Absent reason="Provider evidence unavailable" />
          },
          {
            label: "Acceptance recorded",
            value: provider ? (
              provider.accepted ? (
                "Yes"
              ) : (
                "No"
              )
            ) : (
              <Absent reason="Provider evidence unavailable" />
            )
          },
          { label: "Handler result", value: <Absent reason="Handler result is not stored" /> }
        ]}
      />
      {page.items.length === 0 ? (
        <span {...stylex.props(propertyStyles.term)}>No retained facts</span>
      ) : (
        <ol {...stylex.props(styles.list)} aria-label="Recorded events">
          {/* Preserve the server's tie order: distinct resolution facts can share a timestamp. */}
          {page.items.map((item, index) => (
            <Event
              key={`${item._tag}:${item.observedAt}:${index}`}
              item={item}
              last={index === page.items.length - 1}
            />
          ))}
        </ol>
      )}
      {controls}
      <span {...stylex.props(propertyStyles.term)}>
        Only retained events are shown. A snapshot records the latest state, not every attempt.
      </span>
    </Panel>
  )
}
