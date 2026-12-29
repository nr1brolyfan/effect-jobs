import * as stylex from "@stylexjs/stylex"
import type { Run } from "effect-jobs"

export const stateLabels = {
  Succeeded: "Succeeded",
  Running: "Running",
  Queued: "Queued",
  Scheduled: "Scheduled",
  Retrying: "Retrying",
  Failed: "Failed",
  Defected: "Defected",
  Expired: "Expired",
  Paused: "Paused",
  PauseRequested: "Pause requested",
  CancelRequested: "Cancel requested",
  WaitingForChildren: "Waiting for children",
  Cancelled: "Cancelled"
} as const satisfies Record<Run.State, string>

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
  completed: "#65dfad",
  active: "#79baff",
  pending: "#b4bfce",
  warning: "#ffcb75",
  failure: "#ff898c",
  paused: "#c5a1ff",
  cancelled: "#9da8ba"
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
