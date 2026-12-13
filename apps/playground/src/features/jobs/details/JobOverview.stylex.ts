import * as stylex from "@stylexjs/stylex"
import { colors, radii, typography } from "../../../ui/Theme.stylex.js"

export const styles = stylex.create({
  status: { display: "flex", gap: 6, alignItems: "center", fontWeight: 500 },
  Open: { color: colors.retryScheduled },
  InProgress: { color: colors.active },
  Resolved: { color: colors.completed },
  purchase: {
    display: "flex",
    flexWrap: "wrap",
    justifyContent: "space-between",
    alignItems: "baseline",
    gap: "4px 12px",
    color: colors.muted,
    fontSize: typography.secondary
  },
  store: { color: colors.text, fontWeight: 550, textTransform: "capitalize" },
  references: {
    display: "flex",
    flexBasis: "100%",
    flexWrap: "wrap",
    gap: "4px 12px",
    alignItems: "center",
    justifyContent: "space-between",
    fontSize: typography.small
  },
  reference: { fontFamily: typography.monoFamily, fontSize: typography.small },
  orderLink: {
    display: "inline-flex",
    alignItems: "center",
    gap: 7,
    minHeight: 28,
    borderWidth: 0,
    backgroundColor: "transparent",
    padding: 0,
    cursor: "pointer",
    color: colors.accent,
    textDecoration: { default: "none", ":hover": "underline" },
    outlineColor: colors.focus,
    outlineOffset: 3
  },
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
  explanation: { flexBasis: "100%", color: colors.text, lineHeight: 1.5 },
  code: {
    color: colors.text,
    fontFamily: typography.monoFamily,
    overflowWrap: "anywhere",
    marginInlineStart: { default: "auto", "@media (max-width: 460px)": 0 },
    flexBasis: { default: "auto", "@media (max-width: 460px)": "100%" },
    minWidth: 0
  }
})
