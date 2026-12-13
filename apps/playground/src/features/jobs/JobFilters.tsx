import * as Jobs from "@effect-jobs/playground-contracts/Jobs"
import { JobResolutionState } from "@effect-jobs/playground-contracts/Repairs"
import * as Catalogs from "@effect-jobs/playground-contracts/ScenarioCatalogs"
import { reasons } from "@effect-jobs/playground-contracts/ScenarioFailures"
import { Order } from "@effect-jobs/playground-contracts/Storefront"
import * as stylex from "@stylexjs/stylex"
import { Option, Schema } from "effect"
import { FailureCode } from "effect-jobs/JobFailure"
import { JobId } from "effect-jobs/JobId"
import { useId, useLayoutEffect, useRef } from "react"
import { Button, Field, Icon } from "../../ui/Primitives.js"
import { layout } from "./Dashboard.stylex.js"
import { jobName, queueName } from "./Design.js"
import { catalogName, catalogQueue } from "./details/Navigation.js"
import * as FilterDates from "./FilterDates.js"
import { useFormAtom } from "./FormAtoms.js"
import type { Runtime } from "./Runtime.js"

interface Props {
  readonly runtime: Runtime
  readonly filters: Jobs.JobFilters
  readonly failures: Jobs.FailureCounts | undefined
}

const queues = [...new Set(Catalogs.definitions.map((entry) => entry.catalog.queue))]
const failureTitle = (code: string) => reasons.get(code)?.title ?? code

const readFilters = Schema.decodeUnknownOption(
  Schema.Struct({
    queue: Schema.String,
    failure: Schema.String,
    from: Schema.String,
    through: Schema.String
  })
)

function Search(props: Props) {
  const { filters, runtime } = props
  const applied = filters.order ?? filters.search ?? ""
  const [draft, setDraft] = useFormAtom(applied)
  const value = draft.trim()
  const clear = () => void runtime.run(runtime.filter({ ...filters, search: undefined, order: undefined }))
  useLayoutEffect(() => setDraft(applied), [applied, setDraft])

  return (
    <form
      {...stylex.props(layout.lookup)}
      role="search"
      onSubmit={(event) => {
        event.preventDefault()

        if (!value) {
          clear()

          return
        }

        if (Schema.is(Jobs.IdentifierSearch)(value)) {
          const order = Order.literals.find((id) => id.toLowerCase() === value.toLowerCase())

          void runtime.run(runtime.filter({ ...filters, order, search: order ? undefined : value }))
        }
      }}
    >
      <button {...stylex.props(layout.lookupGo)} type="submit" aria-label="Search jobs" title="Search jobs">
        <Icon name="search" size={16} />
      </button>
      <input
        {...stylex.props(layout.lookupInput)}
        aria-label="Search by job, order or customer ID"
        placeholder="Job, order or customer ID"
        value={draft}
        onChange={(event) => {
          setDraft(event.currentTarget.value)

          if (applied && !event.currentTarget.value) {
            clear()
          }
        }}
        autoComplete="off"
        spellCheck={false}
        enterKeyHint="search"
        maxLength={128}
        pattern={"\\s*[a-zA-Z0-9_\\-]*\\s*"}
        title="Enter an ID or part of one using letters, numbers, underscores or hyphens."
      />
      {Schema.is(Jobs.IdentifierSearch)(value) && !/^(?:ord-|cus_)/i.test(value) && (
        <button
          {...stylex.props(layout.lookupGo)}
          type="button"
          aria-label="Open by job ID"
          title="Open this exact job ID outside the filters"
          onClick={() => {
            if (Schema.is(JobId)(value)) {
              runtime.navigation.openFull(value)
            }
          }}
        >
          Open ID <Icon name="arrow" size={14} />
        </button>
      )}
      {applied && (
        <button {...stylex.props(layout.lookupGo)} type="button" aria-label="Clear ID search" onClick={clear}>
          <Icon name="close" size={15} />
        </button>
      )}
    </form>
  )
}

function AdvancedFilters(
  props: Props & { readonly apply: (next: Jobs.JobFilters) => void; readonly id: string }
) {
  const { filters } = props
  const dates = FilterDates.days(filters)
  const [invalid, setInvalid] = useFormAtom(false)
  const codes = new Set(reasons.keys())

  for (const reason of props.failures ?? []) {
    codes.add(reason.code)
  }

  if (filters.failure) {
    codes.add(filters.failure)
  }

  return (
    <form
      {...stylex.props(layout.advanced)}
      id={props.id}
      aria-label="Advanced job filters"
      onSubmit={(event) => {
        event.preventDefault()
        const fields = readFilters(Object.fromEntries(new FormData(event.currentTarget)))

        if (Option.isNone(fields)) {
          return
        }

        const { from, through, queue, failure } = fields.value
        const range = FilterDates.range(from, through)

        if (!range) {
          setInvalid(true)

          return
        }

        props.apply({
          ...filters,
          queue: catalogQueue(queue),
          failure: Schema.is(FailureCode)(failure) ? failure : undefined,
          updatedFrom: range.updatedFrom,
          updatedBefore: range.updatedBefore
        })
      }}
    >
      <Field label="Queue">
        <select name="queue" defaultValue={filters.queue ?? ""}>
          <option value="">All queues</option>
          {queues.map((queue) => (
            <option key={queue} value={queue}>
              {queueName(queue)}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Last failure">
        <select name="failure" defaultValue={filters.failure ?? ""}>
          <option value="">All reasons</option>
          {[...codes]
            .sort((a, b) => failureTitle(a).localeCompare(failureTitle(b)))
            .map((code) => (
              <option key={code} value={code}>
                {failureTitle(code)}
              </option>
            ))}
        </select>
      </Field>
      <Field label="Updated from · local">
        <input
          type="date"
          name="from"
          min={FilterDates.earliest}
          max={FilterDates.latest}
          defaultValue={dates.from}
        />
      </Field>
      <Field label="Updated through · local">
        <input
          type="date"
          name="through"
          min={FilterDates.earliest}
          max={FilterDates.latest}
          defaultValue={dates.through}
        />
      </Field>
      <Button type="submit" variant="primary">
        Apply
      </Button>
      {invalid && (
        <p role="alert" {...stylex.props(layout.filterError)}>
          Choose a valid date range. The end date must be on or after the start date.
        </p>
      )}
    </form>
  )
}

export function JobFilters(props: Props) {
  const { filters, runtime, failures } = props
  const [open, setOpen] = useFormAtom(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const id = useId()
  const filter = (next: Jobs.JobFilters) => void runtime.run(runtime.filter(next))
  const dates = FilterDates.days(filters)
  const hasDates = dates.from || dates.through
  const count = [filters.failure, filters.queue, hasDates].filter(Boolean).length

  return (
    <>
      <div {...stylex.props(layout.filters)} role="group" aria-label="Job filters">
        <Search {...props} />
        <select
          {...stylex.props(layout.select)}
          aria-label="Job type"
          value={filters.name ?? ""}
          onChange={(event) => filter({ ...filters, name: catalogName(event.target.value) })}
        >
          <option value="">All job types</option>
          {Catalogs.definitions.map((entry) => (
            <option key={entry.catalog.name} value={entry.catalog.name}>
              {jobName(entry.catalog.name)}
            </option>
          ))}
        </select>
        <select
          {...stylex.props(layout.select, layout.resolution)}
          aria-label="Resolution"
          value={filters.needsAttention ? "attention" : (filters.resolution ?? "all")}
          onChange={(event) => {
            const value = event.target.value

            filter({
              ...filters,
              resolution: Schema.is(JobResolutionState)(value) ? value : undefined,
              needsAttention: value === "attention" ? true : undefined
            })
          }}
        >
          <option value="all">All executions</option>
          <option value="attention">Needs attention</option>
          <option value="Open">Open</option>
          <option value="InProgress">In progress</option>
          <option value="Resolved">Resolved</option>
        </select>
        <Button
          ref={trigger}
          {...stylex.props(layout.toggleFilters)}
          aria-label="Filters"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          onClick={() => setOpen(!open)}
        >
          <Icon name={open ? "close" : "filter"} size={16} />{" "}
          <span {...stylex.props(layout.toggleLabel)}>Filters</span>
          {count > 0 && count}
        </Button>
      </div>
      {open && (
        <AdvancedFilters
          {...props}
          key={`${filters.queue}:${filters.failure}:${dates.from}:${dates.through}`}
          id={id}
          apply={(next) => {
            setOpen(false)
            trigger.current?.focus()
            filter(next)
          }}
        />
      )}
      {!open && count > 0 && (
        <div {...stylex.props(layout.filterLine)} role="group" aria-label="Applied filters">
          {filters.queue && (
            <button
              type="button"
              {...stylex.props(layout.filterChip, layout.activeChip)}
              aria-label={`Remove queue ${queueName(filters.queue)}`}
              onClick={() => filter({ ...filters, queue: undefined })}
            >
              {queueName(filters.queue)} <Icon name="close" size={13} />
            </button>
          )}
          {filters.failure && (
            <button
              type="button"
              {...stylex.props(layout.filterChip, layout.activeChip)}
              aria-label={`Remove failure ${failureTitle(filters.failure)}`}
              onClick={() => filter({ ...filters, failure: undefined })}
            >
              {failureTitle(filters.failure)} <Icon name="close" size={13} />
            </button>
          )}
          {hasDates && (
            <button
              type="button"
              {...stylex.props(layout.filterChip, layout.activeChip)}
              aria-label="Remove date range"
              onClick={() => filter({ ...filters, updatedFrom: undefined, updatedBefore: undefined })}
            >
              Updated {dates.from && `from ${dates.from}`} {dates.through && `through ${dates.through}`}{" "}
              <Icon name="close" size={13} />
            </button>
          )}
        </div>
      )}
      {!filters.failure && !!failures?.length && (
        <div
          {...stylex.props(layout.filterLine)}
          role="group"
          aria-label="Top failures"
          title="Last failure per matching row across all pages"
        >
          Top failures
          {failures.slice(0, 3).map((reason) => (
            <button
              type="button"
              key={reason.code}
              {...stylex.props(layout.filterChip)}
              title={reason.code}
              onClick={() => {
                setOpen(false)
                filter({ ...filters, failure: reason.code })
              }}
            >
              {failureTitle(reason.code)} <span {...stylex.props(layout.failureCount)}>{reason.count}</span>
            </button>
          ))}
        </div>
      )}
    </>
  )
}
