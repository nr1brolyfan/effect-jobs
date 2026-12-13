import * as stylex from "@stylexjs/stylex"
import { colors } from "../../ui/Theme.stylex.js"

export const styles = stylex.create({
  panel: {
    position: "absolute",
    top: "50%",
    transform: "translateY(-50%)",
    right: { default: "8%", "@media (max-width: 640px)": "6%" },
    width: "min(25%, 68px)"
  },
  plot: { width: "100%", display: "block", fill: "none", strokeWidth: 6 },
  empty: { stroke: colors.raised },
  hidden: {
    position: "absolute",
    clipPath: "inset(50%)",
    overflow: "hidden",
    width: 1,
    height: 1,
    whiteSpace: "nowrap"
  }
})

export const stateDots = stylex.create({
  Completed: { backgroundColor: colors.completed },
  Active: { backgroundColor: colors.active },
  Pending: { backgroundColor: colors.pending },
  RetryScheduled: { backgroundColor: colors.retryScheduled },
  Dead: { backgroundColor: colors.dead },
  Cancelled: { backgroundColor: colors.cancelled },
  Isolated: { backgroundColor: colors.isolated }
})
