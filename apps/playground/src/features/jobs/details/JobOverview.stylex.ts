import * as stylex from "@stylexjs/stylex"
import { colors, radii, typography } from "../../../ui/Theme.stylex.js"

export const styles = stylex.create({
  status: { display: "flex", gap: 6, alignItems: "center", fontWeight: 500 },
  Open: { color: colors.retryScheduled },
  InProgress: { color: colors.active },
  Resolved: { color: colors.completed },
  failure: {
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: "4px 8px",
    color: colors.retryScheduled,
    backgroundColor: "color-mix(in srgb, currentColor 7%, transparent)",
    borderRadius: radii.md,
    padding: "10px 12px",
    fontSize: typography.secondary
  },
  dead: { color: colors.dead },
  code: {
    color: colors.text,
    fontFamily: typography.monoFamily,
    marginInlineStart: { default: "auto", "@media (max-width: 460px)": 0 },
    flexBasis: { default: "auto", "@media (max-width: 460px)": "100%" },
    minWidth: 0
  }
})
