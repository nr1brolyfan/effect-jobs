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
      "@container (max-width: 435px)": "minmax(0, 1fr) auto auto"
    },
    alignItems: "center",
    gap: "4px 10px",
    fontSize: typography.secondary,
    lineHeight: 1.5,
    overflowWrap: "anywhere"
  },
  unavailable: { color: colors.muted, padding: spacing.md },
  icon: { display: { default: "inline-flex", "@container (max-width: 435px)": "none" } },
  info: { display: { default: "grid", "@container (max-width: 435px)": "contents" }, gap: 2 },
  name: { color: colors.text, fontSize: "15px", fontWeight: 600 },
  relation: {
    color: "#c5cfdf",
    gridColumn: "1 / -1",
    gridRow: 2
  },
  id: {
    gridColumn: "1 / -1",
    gridRow: 3,
    fontFamily: typography.monoFamily,
    color: colors.muted,
    fontSize: typography.small
  }
})
