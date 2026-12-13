import * as stylex from "@stylexjs/stylex"
import { colors, radii, spacing, typography } from "../../../ui/Theme.stylex.js"

export const styles = stylex.create({
  page: {
    color: colors.text,
    fontFamily: typography.fontFamily,
    fontSize: typography.body,
    lineHeight: 1.5,
    padding: { default: spacing.xl, "@media (max-width: 600px)": spacing.md },
    minWidth: 0,
    maxWidth: "1280px",
    marginInline: "auto",
    boxSizing: "border-box"
  },
  header: {
    display: "flex",
    flexDirection: { default: "row", "@media (max-width: 650px)": "column-reverse" },
    justifyContent: "space-between",
    alignItems: { default: "center", "@media (max-width: 650px)": "flex-start" },
    gap: spacing.md,
    marginBottom: spacing.lg
  },
  title: {
    margin: 0,
    minWidth: 0,
    maxWidth: "100%",
    outlineOffset: 4,
    outlineColor: colors.focus,
    borderRadius: radii.md
  },
  identity: {
    display: "flex",
    gap: spacing.md,
    minWidth: 0,
    alignItems: "center"
  },
  icon: {
    display: { default: "grid", "@media (max-width: 400px)": "none" },
    placeItems: "center",
    width: 48,
    height: 48,
    flexShrink: 0,
    color: colors.accent,
    backgroundColor: "rgb(196 246 138 / 9%)",
    borderRadius: 13
  },
  identityText: { display: "grid", gap: spacing.xs, minWidth: 0, overflowWrap: "anywhere" },
  name: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: spacing.sm,
    fontSize: { default: typography.title, "@media (max-width: 650px)": "21px" },
    fontWeight: 600,
    letterSpacing: "-0.035em",
    lineHeight: 1.25
  },
  compact: { fontSize: "21px" },
  version: {
    color: colors.muted,
    fontSize: typography.secondary,
    letterSpacing: "normal",
    fontWeight: 500,
    backgroundColor: colors.raised,
    padding: "2px 6px",
    borderRadius: radii.sm
  },
  id: {
    fontFamily: typography.monoFamily,
    fontSize: { default: typography.secondary, "@media (max-width: 480px)": typography.small },
    lineHeight: 1.5,
    color: colors.muted,
    fontWeight: 400
  },
  layout: { display: "grid", gap: 16, alignItems: "start", minWidth: 0 },
  sections: {
    display: "grid",
    gridTemplateColumns: {
      default: "repeat(2, minmax(0, 1fr))",
      "@media (max-width: 900px)": "minmax(0, 1fr)"
    },
    alignItems: "start",
    gap: 16,
    minWidth: 0
  },
  column: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    gap: 16,
    minWidth: 0
  },
  metadata: { minWidth: 0 }
})
