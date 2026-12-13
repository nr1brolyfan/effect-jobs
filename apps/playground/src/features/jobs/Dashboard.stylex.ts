import * as stylex from "@stylexjs/stylex"
import { colors, radii, spacing, typography } from "../../ui/Theme.stylex.js"

const edge = { borderColor: colors.border, borderWidth: 1, borderStyle: "solid" } as const
const rule = { borderBottomColor: colors.border, borderBottomWidth: 1, borderBottomStyle: "solid" } as const

const focus = {
  outlineStyle: { default: "none", ":focus-visible": "solid" },
  outlineOffset: 2,
  outlineWidth: 2,
  outlineColor: colors.focus
} as const

export const styles = stylex.create({
  detailActions: { display: "grid", gap: spacing.md, minWidth: 0, alignContent: "start" },
  notice: {
    ...edge,
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    padding: spacing.md,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: spacing.sm,
    minWidth: 0,
    overflowWrap: "anywhere",
    color: colors.muted,
    fontSize: typography.secondary
  },
  listNotice: { marginBottom: spacing.md },
  request: { color: colors.retryScheduled, fontFamily: typography.monoFamily, fontSize: typography.small }
})

export const layout = stylex.create({
  app: {
    fontSize: typography.body,
    lineHeight: 1.5,
    minHeight: "100vh",
    maxWidth: 1392,
    marginInline: "auto",
    paddingInline: { default: "4vw", "@media (max-width: 640px)": "12px" },
    paddingBottom: spacing.xxl,
    color: colors.text,
    fontFamily: typography.fontFamily
  },
  topbar: {
    ...rule,
    display: "flex",
    flexWrap: "wrap",
    gap: "4px 16px",
    alignItems: "center",
    justifyContent: "space-between",
    minHeight: 66,
    paddingBlock: 10
  },
  brand: {
    display: "flex",
    alignItems: "center",
    gap: 10,
    fontSize: 16,
    fontWeight: 650,
    letterSpacing: "-0.03em"
  },
  mark: {
    display: "grid",
    placeItems: "center",
    width: 30,
    height: 30,
    flexShrink: 0,
    color: colors.accentText,
    backgroundColor: colors.accent,
    borderRadius: 9
  },
  environment: {
    color: colors.muted,
    fontSize: typography.secondary,
    fontWeight: 450,
    letterSpacing: "normal",
    borderLeftColor: colors.border,
    borderLeftStyle: "solid",
    borderLeftWidth: 1,
    marginLeft: 4,
    paddingLeft: 14
  },
  session: {
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: "2px 12px",
    fontSize: typography.secondary,
    color: colors.muted,
    minWidth: 0
  },
  connection: { display: "inline-flex", alignItems: "center", gap: 8, margin: 0, overflowWrap: "anywhere" },
  indicator: {
    width: 7,
    height: 7,
    flexShrink: 0,
    borderRadius: "50%",
    backgroundColor: colors.retryScheduled
  },
  live: { backgroundColor: colors.completed, boxShadow: "0 0 0 4px #65dfad12" },
  scope: { maxWidth: "100%" },
  scopeText: {
    ...edge,
    position: "absolute",
    marginTop: 8,
    right: "4vw",
    width: "min(288px, 85vw)",
    zIndex: 3,
    borderRadius: radii.md,
    padding: spacing.md,
    backgroundColor: colors.raised,
    overflowWrap: "anywhere"
  },
  summary: { ...focus, paddingBlock: 8, cursor: "pointer", color: colors.text, borderRadius: radii.sm },
  header: {
    display: "flex",
    flexWrap: "wrap",
    justifyContent: "space-between",
    gap: spacing.sm,
    alignItems: "center",
    marginBlock: { default: "28px 20px", "@media (max-width: 640px)": "16px 12px" }
  },
  title: {
    margin: 0,
    fontSize: { default: "30px", "@media (max-width: 640px)": "21px" },
    letterSpacing: "-0.04em",
    lineHeight: 1.3,
    fontWeight: 600
  },
  stats: {
    ...edge,
    display: "grid",
    gridTemplateColumns: {
      default: "repeat(4, minmax(0, 1fr))",
      "@media (max-width: 760px)": "repeat(2, minmax(0, 1fr))"
    },
    gap: 1,
    borderRadius: radii.lg,
    backgroundColor: colors.border,
    marginBottom: { default: 24, "@media (max-width: 640px)": 14 },
    overflow: "hidden"
  },
  stat: {
    position: "relative",
    display: "grid",
    alignContent: "start",
    gap: 4,
    backgroundColor: colors.surface,
    borderWidth: 0,
    color: colors.text,
    padding: {
      default: "18px 22px",
      "@media (max-width: 1000px)": "14px",
      "@media (max-width: 640px)": "10px 12px"
    },
    textAlign: "left",
    minWidth: 0
  },
  attention: {
    ...focus,
    outlineOffset: -3,
    cursor: "pointer",
    backgroundColor: { default: colors.surface, ":hover": colors.raised },
    color: colors.retryScheduled
  },
  statLabel: {
    display: "flex",
    alignItems: "center",
    gap: 7,
    color: colors.muted,
    fontSize: typography.secondary,
    fontWeight: 500
  },
  statValue: {
    fontSize: { default: 30, "@media (max-width: 640px)": 23 },
    fontWeight: 550,
    letterSpacing: "-0.035em",
    lineHeight: 1.25,
    fontVariantNumeric: "tabular-nums"
  },
  statNote: {
    color: colors.muted,
    fontSize: typography.small,
    display: { default: "block", "@media (max-width: 640px)": "none" }
  },
  arrow: {
    marginLeft: "auto",
    color: colors.retryScheduled,
    display: { default: "flex", "@media (max-width: 360px)": "none" }
  },
  panel: { ...edge, minWidth: 0, borderRadius: radii.lg, backgroundColor: colors.surface },
  panelHeading: {
    ...rule,
    padding: { default: "12px 16px", "@media (max-width: 640px)": 10 },
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: "8px 12px"
  },
  resultsLabel: {
    color: colors.muted,
    fontSize: typography.secondary,
    fontVariantNumeric: "tabular-nums",
    marginRight: "auto"
  },
  heading: { margin: 0, fontSize: "16px", fontWeight: 600, letterSpacing: "-0.02em" },
  filters: {
    display: "grid",
    gridTemplateColumns: {
      default: "minmax(245px, 1fr) 165px 156px auto",
      "@media (max-width: 820px)": "repeat(2, minmax(0, 1fr)) auto",
      "@media (max-width: 510px)": "minmax(0, 1fr) minmax(0, 0.65fr) auto"
    },
    alignItems: "center",
    gap: spacing.sm,
    minWidth: 0,
    width: { default: "min(100%, 735px)", "@media (max-width: 1100px)": "100%" }
  },
  select: {
    ...edge,
    ...focus,
    minHeight: { default: 36, "@media (pointer: coarse)": 44 },
    flex: "1 1 124px",
    width: "100%",
    minWidth: 0,
    maxWidth: "100%",
    paddingInline: 9,
    borderRadius: radii.md,
    color: colors.text,
    fontSize: typography.secondary,
    backgroundColor: colors.canvas,
    cursor: "pointer"
  },
  lookup: {
    display: "flex",
    gridColumn: {
      default: "auto",
      "@media (max-width: 820px)": "1 / -1",
      "@media (max-width: 510px)": "1 / 3"
    },
    alignItems: "center",
    minWidth: 0,
    gap: 4,
    paddingInline: 8,
    borderRadius: radii.md,
    ...edge,
    backgroundColor: colors.canvas,
    color: colors.muted
  },
  lookupInput: {
    ...focus,
    borderWidth: 0,
    minWidth: 0,
    width: 140,
    flex: 1,
    backgroundColor: "transparent",
    color: colors.text,
    fontSize: typography.secondary,
    minHeight: { default: 34, "@media (pointer: coarse)": 42 },
    "::placeholder": { color: colors.muted }
  },
  lookupGo: {
    ...focus,
    display: "inline-flex",
    alignItems: "center",
    minHeight: 30,
    gap: 4,
    fontSize: typography.small,
    whiteSpace: "nowrap",
    borderWidth: 0,
    padding: 4,
    cursor: "pointer",
    backgroundColor: "transparent",
    color: colors.accent
  },
  toggleFilters: {
    gridColumn: { default: "auto", "@media (max-width: 510px)": "3" },
    gridRow: { default: "auto", "@media (max-width: 510px)": "1" },
    whiteSpace: "nowrap"
  },
  toggleLabel: { display: { default: "inline", "@media (max-width: 510px)": "none" } },
  resolution: { gridColumn: { default: "auto", "@media (max-width: 510px)": "2 / -1" } },
  advanced: {
    flexBasis: "100%",
    display: "grid",
    gridTemplateColumns: {
      default: "minmax(145px, 1fr) minmax(200px, 1.4fr) repeat(2, minmax(155px, 1fr)) auto",
      "@media (max-width: 950px)": "repeat(2, minmax(0, 1fr))",
      "@media (max-width: 395px)": "minmax(0, 1fr)"
    },
    alignItems: "end",
    gap: "8px 12px",
    minWidth: 0,
    colorScheme: "dark",
    paddingBlock: 6
  },
  filterLine: {
    display: "flex",
    flexBasis: "100%",
    gap: 8,
    flexWrap: "wrap",
    alignItems: "center",
    minWidth: 0,
    fontSize: typography.small,
    color: colors.muted
  },
  filterChip: {
    ...focus,
    ...edge,
    display: "inline-flex",
    alignItems: "center",
    textAlign: "left",
    gap: 7,
    minHeight: { default: 29, "@media (pointer: coarse)": 36 },
    maxWidth: "100%",
    paddingInline: 9,
    borderRadius: radii.md,
    color: colors.text,
    backgroundColor: { default: colors.surface, ":hover": colors.raised },
    overflowWrap: "anywhere",
    cursor: "pointer"
  },
  activeChip: {
    borderColor: "color-mix(in srgb, currentColor 32%, transparent)",
    color: colors.accent
  },
  failureCount: {
    color: colors.retryScheduled,
    fontWeight: 600,
    fontVariantNumeric: "tabular-nums"
  },
  filterError: { margin: 0, gridColumn: "1 / -1", color: colors.dead, fontSize: typography.secondary },
  hint: {
    margin: 0,
    padding: "8px 16px",
    color: colors.muted,
    fontSize: typography.secondary,
    overflowWrap: "anywhere"
  },
  tabs: { ...rule, display: "flex", overflowX: "auto", scrollbarWidth: "thin", padding: "6px 10px", gap: 3 },
  tab: { flexShrink: 0, fontSize: typography.secondary, whiteSpace: "nowrap" },
  dot: { width: 6, height: 6, borderRadius: "50%" },
  pagination: {
    padding: { default: 16, "@media (max-width: 640px)": 10 },
    display: "flex",
    alignItems: "center",
    gap: "12px 20px",
    flexWrap: "wrap"
  },
  pageSize: {
    display: "flex",
    alignItems: "center",
    gap: 10,
    marginLeft: { default: "auto", "@media (max-width: 640px)": 0 }
  },
  pageSizeLabel: { color: colors.muted, fontSize: typography.small, whiteSpace: "nowrap" },
  pageSizeSelect: { width: 65, flex: "0 0 65px" },
  empty: {
    minHeight: 160,
    display: "grid",
    justifyItems: "center",
    alignContent: "center",
    gap: 10,
    padding: 20,
    textAlign: "center"
  },
  scenario: {
    ...edge,
    flexBasis: "100%",
    marginTop: 8,
    backgroundColor: colors.surface,
    padding: 16,
    borderRadius: radii.lg,
    minWidth: 0
  },
  scenarioBody: { display: "flex", gap: 12, flexWrap: "wrap", alignItems: "end", minWidth: 0 }
})
