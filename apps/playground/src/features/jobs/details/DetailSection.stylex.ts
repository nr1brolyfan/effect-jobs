import * as stylex from "@stylexjs/stylex"
import { colors, motion, radii, spacing, typography } from "../../../ui/Theme.stylex.js"

const interactive = {
  borderWidth: 1,
  borderStyle: "solid",
  borderColor: { default: colors.border, ":hover:enabled": "#535e70" },
  borderRadius: radii.md,
  backgroundColor: { default: "#191d25", ":hover:enabled": "#222833" },
  color: { default: colors.muted, ":hover:enabled": colors.accent },
  padding: spacing.md,
  outlineStyle: { default: "none", ":focus-visible": "solid" },
  outlineColor: colors.focus,
  outlineOffset: 2,
  outlineWidth: 2,
  cursor: { default: "pointer", ":disabled": "not-allowed" },
  textAlign: "left",
  minWidth: 0,
  width: "100%",
  transitionProperty: "background-color, color, border-color",
  transitionDuration: { default: motion.fast, "@media (prefers-reduced-motion: reduce)": "0s" }
} as const

export const styles = stylex.create({
  interactive,
  header: {
    display: "flex",
    gap: spacing.sm,
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    minWidth: 0
  },
  heading: {
    display: "flex",
    gap: spacing.sm,
    alignItems: "center",
    margin: 0,
    fontSize: "16px",
    fontWeight: 600,
    letterSpacing: "-0.02em",
    lineHeight: 1.5
  },
  symbol: { display: "inline-flex", color: colors.muted },
  metrics: {
    display: "grid",
    gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
    margin: 0,
    paddingBlock: 14,
    borderBlockWidth: 1,
    borderBlockStyle: "solid",
    borderBlockColor: colors.border
  },
  metric: {
    display: "flex",
    flexDirection: "column",
    justifyContent: "space-between",
    gap: spacing.xs,
    paddingInlineStart: { default: 16, "@media (max-width: 500px)": spacing.sm, ":first-child": 0 },
    paddingInlineEnd: { default: 16, "@media (max-width: 500px)": spacing.sm, ":last-child": 0 },
    borderInlineStartWidth: { default: 1, ":first-child": 0 },
    borderInlineStartStyle: "solid",
    borderInlineStartColor: colors.border
  },
  label: { color: colors.muted, fontSize: typography.secondary, lineHeight: 1.4 },
  number: { margin: 0, fontSize: 18, fontWeight: 550, fontVariantNumeric: "tabular-nums", lineHeight: 1.35 },
  limit: { color: colors.muted, fontSize: typography.body, fontWeight: 400 },
  actions: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(min(224px, 100%), 1fr))",
    gap: spacing.sm
  },
  action: {
    ...interactive,
    display: "grid",
    gridTemplateColumns: "auto minmax(0, 1fr) auto",
    gap: 10,
    alignItems: "center",
    lineHeight: 1.45,
    opacity: { default: 1, ":disabled": 0.68 }
  },
  description: { display: "grid", gap: 2 },
  title: { color: colors.text, fontSize: typography.body, fontWeight: 550 },
  caption: { color: colors.muted, fontSize: typography.secondary }
})
