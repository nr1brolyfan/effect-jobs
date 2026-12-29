import { descriptions, Scenario } from "@effect-jobs/playground-contracts/Dashboard"
import { Schema } from "effect"
import { Run } from "effect-jobs"
import { Activity, RefreshCw } from "lucide-react"
import { useState } from "react"
import { DateTime } from "../../ui/DateTime.js"
import { Pagination } from "../../ui/Pagination.js"
import { Badge, Button, Field, Panel } from "../../ui/Primitives.js"
import { stateLabels } from "../../ui/Theme.stylex.js"
import { OperatorControls } from "./OperatorControls.js"
import { useDashboard } from "./Runtime.js"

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
  const run = runs.find((row) => row.id === id)
  const detail = snapshot?.detail?.id === id ? snapshot.detail : null

  const filtered = runs
    .filter(
      (row) =>
        (!state || row._tag === state) &&
        `${row.name} ${row.id} ${row.queue}`.toLowerCase().includes(search.trim().toLowerCase())
    )
    .reverse()

  const pages = Math.ceil(filtered.length / size)
  const current = Math.max(1, Math.min(page, pages))
  const disabled = busy || !!pending || offline

  const counts = [
    ["Total runs", runs.length],
    ["In flight", runs.filter((row) => !Run.terminal(row._tag)).length],
    ["Succeeded", runs.filter((row) => row._tag === "Succeeded").length],
    ["Failed", runs.filter((row) => row._tag === "Failed" || row._tag === "Defected").length]
  ]

  return (
    <div className="dashboard">
      <header>
        <strong>
          <Activity size={20} /> Effect Jobs
        </strong>
        <span>{demo ? "Public demo · Read only" : "Private sandbox"}</span>
        <a href={demo ? "https://effect-jobs.dev/docs/playground" : "/docs/playground"}>Guide ↗</a>
      </header>
      <div className="tools">
        <h1>Job runs</h1>
        <span className="live">{offline ? "Updates interrupted" : snapshot ? "● Live" : "Connecting…"}</span>
        <Button onClick={refreshNow}>
          <RefreshCw size={15} /> Refresh
        </Button>
      </div>
      <div className="stats">
        {counts.map(([label, count]) => (
          <Panel key={label}>
            {label}
            <strong>{snapshot ? count : "–"}</strong>
          </Panel>
        ))}
      </div>
      {sandbox && (
        <Panel className="tools">
          <Field label="Storefront scenario">
            <select
              value={scenario}
              onChange={(event) => setScenario(Schema.decodeUnknownSync(Scenario)(event.target.value))}
            >
              {Scenario.literals.map((value) => (
                <option key={value} value={value}>
                  {descriptions[value]}
                </option>
              ))}
            </select>
          </Field>
          <Button
            variant="primary"
            disabled={disabled}
            onClick={() => send({ sandbox, scenario, key: crypto.randomUUID() })}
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
        <div className={id ? "split" : ""}>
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
                  {Run.State.literals.map((value) => (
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
                  {filtered.slice((current - 1) * size, current * size).map((row) => (
                    <tr key={row.id} aria-selected={row.id === id}>
                      <td>
                        <button className="inspect" onClick={() => select(row.id)}>
                          {row.name}
                          <code>{row.id.slice(0, 8)}</code>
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
                pages={Array.from({ length: pages }, (_, i) => i + 1)}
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
                <h2>{run?.name ?? "Run details"}</h2>
                <Button onClick={() => select(null)}>Close</Button>
              </div>
              {!run ? (
                <p>Run unavailable in this sandbox.</p>
              ) : (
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
                  {runs
                    .filter((next) => next.previousId === run.id)
                    .map((next) => (
                      <Button key={next.id} onClick={() => select(next.id)}>
                        Retry {next.id.slice(0, 8)}
                      </Button>
                    ))}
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
                    {detail?.events.map((event) => (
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
                      {detail?.history.map((entry) => (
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
              )}
            </Panel>
          )}
        </div>
      )}
    </div>
  )
}
