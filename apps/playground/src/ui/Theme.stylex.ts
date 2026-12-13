import * as stylex from "@stylexjs/stylex"
import type { JobState } from "effect-jobs/JobLifecycle"

export const stateOrder = [
  "Completed",
  "Active",
  "Pending",
  "RetryScheduled",
  "Dead",
  "Isolated",
  "Cancelled"
] as const

// The literals also feed SVG fills. Keep this as the single state palette.
export const stateColors = {
  Completed: "#65dfad",
  Active: "#79baff",
  Pending: "#b4bfce",
  RetryScheduled: "#ffcb75",
  Dead: "#ff898c",
  Isolated: "#c5a1ff",
  Cancelled: "#9da8ba"
} as const satisfies Record<typeof JobState.Type, string>

export const stateLabels = {
  Completed: "Completed",
  Active: "Active",
  Pending: "Pending",
  RetryScheduled: "Retry scheduled",
  Dead: "Dead",
  Isolated: "Isolated",
  Cancelled: "Cancelled"
} as const satisfies Record<typeof JobState.Type, string>

export const colors = stylex.defineVars({
  canvas: "#0c0e12",
  surface: "#14171d",
  raised: "#1e232c",
  text: "#f0f3f8",
  muted: "#a0abbd",
  border: "#2b303b",
  accent: "#c4f68a",
  accentText: "#14200b",
  focus: "#c4f68a",
  completed: stateColors.Completed,
  active: stateColors.Active,
  pending: stateColors.Pending,
  retryScheduled: stateColors.RetryScheduled,
  dead: stateColors.Dead,
  isolated: stateColors.Isolated,
  cancelled: stateColors.Cancelled
})

export const spacing = stylex.defineVars({
  xs: "4px",
  sm: "8px",
  md: "12px",
  lg: "20px",
  xl: "28px",
  xxl: "36px"
})

export const radii = stylex.defineVars({
  sm: "4px",
  md: "7px",
  lg: "10px",
  pill: "999px"
})

export const typography = stylex.defineVars({
  fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  monoFamily: '"SFMono-Regular", Consolas, "Liberation Mono", monospace',
  small: "12px",
  secondary: "13px",
  body: "14px",
  title: "28px"
})

export const shadows = stylex.defineVars({
  panel: "0 12px 32px rgb(0 0 0 / 12%)"
})

export const motion = stylex.defineVars({
  fast: "120ms"
})
