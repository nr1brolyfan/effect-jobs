import * as stylex from "@stylexjs/stylex"
import { colors, spacing, radii, typography } from "../../ui/Theme.stylex.js"

export const styles = stylex.create({
  actions: { display: "flex", flexWrap: "wrap", gap: spacing.sm },
  dialog: {
    backgroundColor: colors.surface,
    color: colors.text,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: colors.border,
    borderRadius: radii.md,
    padding: spacing.lg,
    maxWidth: "480px",
    width: "calc(100% - 48px)",
    boxSizing: "border-box",
    fontFamily: typography.fontFamily,
    fontSize: typography.body
  },
  heading: { fontSize: "18px", marginTop: 0 },
  warning: { lineHeight: 1.5 }
})
