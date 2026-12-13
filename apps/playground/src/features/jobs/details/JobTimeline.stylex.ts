import * as stylex from "@stylexjs/stylex"
import { colors, radii, spacing, typography } from "../../../ui/Theme.stylex.js"

export const styles = stylex.create({
  order: {
    display: "inline-flex",
    alignItems: "center",
    gap: 5,
    color: colors.muted,
    fontSize: typography.secondary
  },
  list: { padding: 0, margin: 0, listStyle: "none" },
  fact: {
    display: "grid",
    gridTemplateColumns: "32px minmax(0, 1fr)",
    gap: spacing.md,
    position: "relative",
    paddingBottom: { default: spacing.lg, ":last-child": 0 }
  },
  connector: {
    position: "absolute",
    top: 35,
    bottom: 3,
    left: 15,
    width: 2,
    borderRadius: radii.pill,
    backgroundColor: "#343c49"
  },
  marker: {
    display: "grid",
    placeItems: "center",
    width: 32,
    height: 32,
    borderRadius: radii.pill,
    backgroundColor: "color-mix(in srgb, currentColor 10%, transparent)",
    borderColor: "color-mix(in srgb, currentColor 22%, transparent)",
    borderWidth: 1,
    borderStyle: "solid"
  },
  Snapshot: { color: colors.active },
  Operator: { color: colors.isolated },
  Resolution: { color: colors.accent },
  content: { display: "grid", gap: 2, alignContent: "start" },
  header: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    columnGap: spacing.sm,
    marginInline: -8
  },
  title: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: spacing.sm,
    paddingInline: 8,
    minHeight: 32
  },
  reason: { color: "#c5cfdf", fontSize: typography.secondary },
  toggle: {
    display: "inline-flex",
    alignItems: "center",
    gap: spacing.xs,
    justifySelf: "start",
    cursor: "pointer",
    color: { default: colors.muted, ":hover": colors.accent },
    backgroundColor: "transparent",
    fontSize: typography.secondary,
    padding: 0,
    minHeight: { default: 28, "@media (pointer: coarse)": 44 },
    borderWidth: 0,
    borderRadius: radii.sm,
    outlineColor: colors.focus,
    outlineOffset: 2
  }
})
