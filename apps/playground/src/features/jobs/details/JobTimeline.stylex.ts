import * as stylex from "@stylexjs/stylex"
import { colors, spacing, typography } from "../../../ui/Theme.stylex.js"

export const styles = stylex.create({
  panel: {
    padding: spacing.lg,
    minWidth: 0,
    overflowWrap: "anywhere",
    display: "grid",
    gap: spacing.md
  },
  list: { padding: 0, margin: "8px 0 0 6px", listStyle: "none", display: "grid" },
  fact: {
    position: "relative",
    paddingLeft: spacing.lg,
    paddingBottom: spacing.lg,
    borderLeftWidth: "1px",
    borderLeftStyle: "solid",
    borderLeftColor: colors.border,
    "::before": {
      content: '""',
      position: "absolute",
      left: -5,
      top: 6,
      width: 9,
      height: 9,
      borderRadius: "50%",
      backgroundColor: colors.accent,
      boxShadow: `0 0 0 4px ${colors.raised}`
    },
    display: "grid",
    gap: spacing.md,
    minWidth: 0
  },
  factHeader: {
    display: "flex",
    flexWrap: "wrap",
    gap: spacing.md,
    alignItems: "center"
  },
  empty: { color: colors.muted, fontSize: typography.secondary }
})
