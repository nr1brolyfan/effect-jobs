import type { JobStats } from "@effect-jobs/playground-contracts/Jobs"
import * as stylex from "@stylexjs/stylex"
import { useId } from "react"
import { stateColors, stateLabels, stateOrder } from "../../ui/Theme.stylex.js"
import { styles } from "./StatsChart.stylex.js"

const numbers = new Intl.NumberFormat("en")

/** Counts are global. The readable legend includes states with no visible arc. */
export const StatsChart = (props: { readonly stats: JobStats | undefined }) => {
  const { stats } = props
  const heading = useId()
  let offset = 0

  const segments = stateOrder.map((state) => {
    const count = stats?.[state] ?? 0
    const share = stats?.total ? (count * 100) / stats.total : 0
    const start = offset
    offset += share

    return { state, count, share, start, percent: `${Math.round(share)}%` }
  })

  return (
    <section {...stylex.props(styles.panel)} aria-labelledby={heading}>
      <h2 id={heading} {...stylex.props(styles.hidden)}>
        Job distribution
      </h2>
      <svg viewBox="0 0 64 64" data-distribution="" aria-hidden="true" {...stylex.props(styles.plot)}>
        <circle cx="32" cy="32" r="28" {...stylex.props(styles.empty)} />
        {segments.map(
          (item) =>
            item.count > 0 && (
              <circle
                key={item.state}
                cx="32"
                cy="32"
                r="28"
                pathLength={100}
                transform="rotate(-90 32 32)"
                stroke={stateColors[item.state]}
                strokeDasharray={`${item.share} ${100 - item.share}`}
                strokeDashoffset={-item.start}
              >
                <title>
                  {stateLabels[item.state]}: {numbers.format(item.count)} jobs · {item.percent}
                </title>
              </circle>
            )
        )}
      </svg>
      <div {...stylex.props(styles.hidden)}>
        {!stats && <p role="status">Loading job statistics…</p>}
        {stats?.total === 0 && <p>No jobs yet.</p>}
        <strong>{stats ? numbers.format(stats.total) : "—"}</strong> <span>Total jobs</span>
        <ul aria-label="Jobs by state">
          {segments.map((item) => (
            <li key={item.state}>
              {stateLabels[item.state]} {stats ? `${numbers.format(item.count)} ${item.percent}` : "—"}
            </li>
          ))}
        </ul>
      </div>
    </section>
  )
}
