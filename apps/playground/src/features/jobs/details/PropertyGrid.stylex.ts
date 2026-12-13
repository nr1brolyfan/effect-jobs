import * as stylex from "@stylexjs/stylex"
import { colors, spacing, typography } from "../../../ui/Theme.stylex.js"

export const styles = stylex.create({
  grid: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    gap: spacing.sm,
    margin: 0,
    minWidth: 0,
    width: "100%"
  },
  row: {
    display: "grid",
    gridTemplateColumns: {
      default: "minmax(104px, 32%) minmax(0, 1fr)",
      "@media (max-width: 460px)": "minmax(0, 1fr)"
    },
    gap: "2px 12px",
    alignItems: "baseline",
    minWidth: 0
  },
  term: {
    margin: 0,
    color: colors.muted,
    fontSize: typography.secondary,
    overflowWrap: "anywhere"
  },
  value: { margin: 0, minWidth: 0, overflowWrap: "anywhere", lineHeight: 1.5 },
  mono: { fontFamily: typography.monoFamily, fontSize: typography.secondary },
  absent: { color: colors.muted },
  panel: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    gap: 16
  },
  countdown: {
    display: "inline-flex",
    gap: 6,
    alignItems: "center",
    color: colors.retryScheduled,
    fontSize: typography.secondary,
    fontVariantNumeric: "tabular-nums"
  },
  due: { color: colors.completed },
  times: { display: "grid", margin: 0, gap: spacing.xs },
  timeRow: {
    display: "grid",
    gridTemplateColumns: "auto minmax(0, 1fr)",
    alignItems: "center",
    columnGap: 6
  },
  time: { margin: 0, minWidth: 0, marginInlineEnd: -8, justifySelf: "end" },
  missing: { marginInlineEnd: 0 },
  heading: { margin: 0, fontSize: "16px", fontWeight: 600, lineHeight: 1.4 },
  advanced: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(min(360px, 100%), 1fr))",
    gap: spacing.lg,
    marginTop: spacing.lg
  },
  section: {
    display: "grid",
    gap: spacing.md,
    alignContent: "start",
    minWidth: 0,
    borderTopStyle: "solid",
    borderTopColor: colors.border,
    borderTopWidth: 1,
    paddingTop: 16
  },
  sectionSummary: {
    cursor: "pointer",
    fontWeight: 600,
    outlineStyle: { default: "none", ":focus-visible": "solid" },
    outlineWidth: "2px",
    outlineColor: colors.focus
  }
})
