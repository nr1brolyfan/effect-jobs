import { descriptions, Scenario } from "@effect-jobs/playground-contracts/Dashboard"
import { Run } from "effect-jobs"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Number from "effect/Number"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import * as String from "effect/String"
import { Activity, RefreshCw } from "lucide-react"
import { useState } from "react"
import { DateTime } from "../../ui/DateTime.tsx"
import { Pagination } from "../../ui/Pagination.tsx"
import { Badge, Button, Field, Panel } from "../../ui/Primitives.tsx"
import { stateLabels } from "../../ui/Theme.stylex.ts"
import { OperatorControls } from "./OperatorControls.tsx"
import { requestKey, useDashboard } from "./Runtime.ts"

const size = 10

export function Dashboard(props: { demo: boolean }) {
  const { demo } = props
  const { snapshot, id, select, offline, busy, pending, message, send, refreshNow } = useDashboard(demo)
  const [search, setSearch] = useState("")
  const [state, setState] = useState("")
  const [scenario, setScenario] = useState<Scenario>("Export")
  const [page, setPage] = useState(1)
  const runs = snapshot?.runs ?? []
  const sandbox = snapshot?.sandbox
  const selected = Array.findFirst(runs, (row) => row.id === id)

  const detail = Option.fromNullishOr(snapshot?.detail).pipe(
    Option.filter((value) => value.id === id),
    Option.getOrNull
  )

  const query = String.toLowerCase(String.trim(search))

  const filtered = Array.reverse(
    Array.filter(
      runs,
      (row) =>
        (!state || Predicate.isTagged(row, state)) &&
        String.includes(String.toLowerCase(`${row.name} ${row.id} ${row.queue}`), query)
    )
  )

  const pages = Math.ceil(filtered.length / size)
  const current = Number.clamp(page, { minimum: 1, maximum: Math.max(1, pages) })
  const visible = Array.take(Array.drop(filtered, (current - 1) * size), size)

  const header = Boolean.match(demo, {
    onTrue: () => ({ title: "Public demo · Read only", guide: "https://effect-jobs.dev/docs/playground" }),
    onFalse: () => ({ title: "Private sandbox", guide: "/docs/playground" })
  })

  const status = Boolean.match(offline, {
    onTrue: () => "Updates interrupted",
    onFalse: () => Boolean.match(!!snapshot, { onTrue: () => "● Live", onFalse: () => "Connecting…" })
  })

  const disabled = busy || !!pending || offline

  const counts = [
    ["Total runs", runs.length],
    ["In flight", Array.filter(runs, (row) => !Run.terminal(row._tag)).length],
    ["Succeeded", Array.filter(runs, Predicate.isTagged("Succeeded")).length],
    [
      "Failed",
      Array.filter(runs, (row) => Predicate.isTagged(row, "Failed") || Predicate.isTagged(row, "Defected"))
        .length
    ]
  ]

  return (
    <div className="dashboard">
      <header>
        <strong>
          <Activity size={20} /> Effect Jobs
        </strong>
        <span>{header.title}</span>
        <a href={header.guide}>Guide ↗</a>
      </header>
      <div className="tools">
        <h1>Job runs</h1>
        <span className="live">{status}</span>
        <Button onClick={refreshNow}>
          <RefreshCw size={15} /> Refresh
        </Button>
      </div>
      <div className="stats">
        {Array.map(counts, ([label, count]) => (
          <Panel key={label}>
            {label}
            <strong>{Boolean.match(!!snapshot, { onTrue: () => count, onFalse: () => "–" })}</strong>
          </Panel>
        ))}
      </div>
      {sandbox && (
        <Panel className="tools">
          <Field label="Storefront scenario">
            <select
              value={scenario}
              onChange={(event) => {
                const value = event.target.value

                Schema.asserts(Scenario, value)
                setScenario(value)
              }}
            >
              {Array.map(Scenario.literals, (value) => (
                <option key={value} value={value}>
                  {descriptions[value]}
                </option>
              ))}
            </select>
          </Field>
          <Button
            variant="primary"
            disabled={disabled}
            onClick={() => send({ sandbox, scenario, key: requestKey() })}
          >
            Launch scenario
          </Button>
        </Panel>
      )}
      <div role="status">
        {message}{" "}
        {pending && !busy && sandbox === pending.sandbox && (
          <Button onClick={() => send(pending, true)}>Check receipt</Button>
        )}
      </div>
      {snapshot && (
        <div className={Boolean.match(!!id, { onTrue: () => "split", onFalse: () => "" })}>
          <Panel aria-label="Run list">
            <div className="tools">
              <Field label="Search">
                <input
                  placeholder="Job, queue or run ID"
                  type="search"
                  value={search}
                  onChange={(event) => {
                    setSearch(event.target.value)
                    setPage(1)
                  }}
                />
              </Field>
              <Field label="State">
                <select
                  value={state}
                  onChange={(event) => {
                    setState(event.target.value)
                    setPage(1)
                  }}
                >
                  <option value="">All states</option>
                  {Array.map(Run.State.literals, (value) => (
                    <option key={value} value={value}>
                      {stateLabels[value]}
                    </option>
                  ))}
                </select>
              </Field>
              <span>{filtered.length} matching</span>
            </div>
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Job / run ID</th>
                    <th>State</th>
                    <th>Queue</th>
                    <th>Attempt</th>
                    <th>Updated</th>
                  </tr>
                </thead>
                <tbody>
                  {Array.map(visible, (row) => (
                    <tr key={row.id} aria-selected={row.id === id}>
                      <td>
                        <button className="inspect" onClick={() => select(row.id)}>
                          {row.name}
                          <code>{String.slice(row.id, 0, 8)}</code>
                        </button>
                      </td>
                      <td>
                        <Badge state={row._tag} />
                      </td>
                      <td>{row.queue}</td>
                      <td>{row.attempt}</td>
                      <td>
                        <DateTime compact value={row.updatedAt} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!filtered.length && <p>No matching runs.</p>}
            {pages > 1 && (
              <Pagination
                current={current}
                pages={Array.range(1, pages)}
                hasNext={current < pages}
                hasPrevious={current > 1}
                onPage={setPage}
                onFirst={() => setPage(1)}
                onPrevious={() => setPage(current - 1)}
                onNext={() => setPage(current + 1)}
              />
            )}
          </Panel>
          {id && (
            <Panel aria-label="Run details" className="details">
              <div className="tools">
                <h2>{Option.getOrUndefined(selected)?.name ?? "Run details"}</h2>
                <Button onClick={() => select(null)}>Close</Button>
              </div>
              {Option.match(selected, {
                onNone: () => <p>Run unavailable in this sandbox.</p>,
                onSome: (run) => (
                  <>
                    <code>{run.id}</code>
                    <p>
                      <Badge state={run._tag} /> · Revision {run.revision} · Attempt {run.attempt}
                    </p>
                    {run.failure && <p>Failure: {run.failure}</p>}
                    {run.progress && (
                      <p>
                        Progress: {run.progress.completed} / {run.progress.total}
                      </p>
                    )}
                    <div>
                      Created <DateTime value={run.createdAt} />
                    </div>
                    {!Run.terminal(run._tag) && (
                      <div>
                        Available <DateTime value={run.availableAt} />
                      </div>
                    )}
                    {run.previousId && <Button onClick={() => select(run.previousId)}>Previous run</Button>}
                    {Array.map(
                      Array.filter(runs, (next) => next.previousId === run.id),
                      (next) => (
                        <Button key={next.id} onClick={() => select(next.id)}>
                          Retry {String.slice(next.id, 0, 8)}
                        </Button>
                      )
                    )}
                    {sandbox && (
                      <OperatorControls
                        key={run.id}
                        run={run}
                        sandbox={sandbox}
                        disabled={disabled}
                        send={send}
                      />
                    )}
                    <h3>Timeline</h3>
                    <ol>
                      {Array.map(detail?.events ?? [], (event) => (
                        <li key={event.cursor}>
                          <DateTime compact value={event.at} /> {event.action} · {stateLabels[event.state]}{" "}
                          {event.retry ?? event.failure}
                        </li>
                      ))}
                    </ol>
                    {sandbox && (
                      <>
                        <h3>Operator history</h3>
                        {!detail?.history.length && <p>No recorded actions.</p>}
                        {Array.map(detail?.history ?? [], (entry) => (
                          <p key={entry.request.key}>
                            <DateTime compact value={entry.observedAt} /> {entry.request.action} ·{" "}
                            {entry.outcome} · {entry.request.reason}
                            <code>{entry.request.actor}</code>
                            <code>Request {entry.request.key}</code>
                          </p>
                        ))}
                      </>
                    )}
                  </>
                )
              })}
            </Panel>
          )}
        </div>
      )}
    </div>
  )
}
