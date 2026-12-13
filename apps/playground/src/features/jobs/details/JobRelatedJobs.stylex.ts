import * as stylex from "@stylexjs/stylex"
import { colors, spacing, typography } from "../../../ui/Theme.stylex.js"

export const styles = stylex.create({
  list: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    gap: spacing.sm,
    containerType: "inline-size",
    listStyle: "none",
    margin: 0,
    padding: 0
  },
  row: {
    display: "grid",
    gridTemplateColumns: {
      default: "auto minmax(0, 1fr) auto auto",
      "@container (max-width: 435px)": "auto minmax(0, 1fr) auto"
    },
    alignItems: "center",
    gap: "8px 12px",
    fontSize: typography.secondary,
    lineHeight: 1.5
  },
  unavailable: { color: colors.muted, padding: spacing.md },
  info: {
    display: "grid",
    gap: 2,
    gridColumn: { default: "auto", "@container (max-width: 435px)": "1 / -1" },
    gridRow: { default: "auto", "@container (max-width: 435px)": "2" }
  },
  name: { color: colors.text, fontSize: "15px", fontWeight: 600 },
  relation: { color: "#c5cfdf" },
  id: { fontFamily: typography.monoFamily, color: colors.muted, fontSize: typography.small }
})
