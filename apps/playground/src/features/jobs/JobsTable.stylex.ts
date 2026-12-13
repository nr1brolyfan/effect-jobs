import * as stylex from "@stylexjs/stylex"
import { colors, radii, typography } from "../../ui/Theme.stylex.js"

const rule = { borderBottomColor: colors.border, borderBottomStyle: "solid", borderBottomWidth: 1 } as const
const ellipsis = { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } as const
const tablet = "@media (min-width: 721px) and (max-width: 1000px)"

export const styles = stylex.create({
  container: { width: "100%", overflowX: "auto" },
  table: {
    width: "100%",
    tableLayout: "fixed",
    borderCollapse: "collapse",
    textAlign: "left",
    fontSize: typography.secondary,
    fontVariantNumeric: "tabular-nums"
  },
  head: { display: { default: "table-header-group", "@media (max-width: 720px)": "none" } },
  th: {
    ...rule,
    padding: { default: "9px 14px", [tablet]: "9px 8px" },
    color: colors.muted,
    backgroundColor: colors.raised,
    fontSize: typography.small,
    fontWeight: 500
  },
  row: {
    ...rule,
    position: "relative",
    backgroundColor: { default: "transparent", ":hover": colors.raised, ":focus-within": colors.raised },
    display: { default: "table-row", "@media (max-width: 720px)": "grid" },
    gridTemplateColumns: "minmax(0, 1fr) auto",
    alignItems: "center",
    padding: { default: 0, "@media (max-width: 720px)": "12px 10px 4px" },
    columnGap: 6
  },
  selected: { backgroundColor: colors.raised },
  cell: {
    minWidth: 0,
    padding: { default: "10px 14px", [tablet]: "10px 8px", "@media (max-width: 720px)": 0 },
    overflowWrap: "anywhere",
    color: colors.muted
  },
  identity: {
    width: { default: "24%", [tablet]: "31%", "@media (max-width: 720px)": "100%" }
  },
  title: { display: "flex", alignItems: "center", gap: { default: 12, [tablet]: 8 }, minWidth: 0 },
  icon: {
    display: { default: "grid", "@media (max-width: 380px)": "none" },
    placeItems: "center",
    width: 32,
    height: 32,
    flexShrink: 0,
    borderRadius: 9,
    backgroundColor: "rgb(168 185 214 / 9%)",
    color: "#bfcbe1"
  },
  contract: { minWidth: 0 },
  name: { ...ellipsis, display: "block", fontWeight: 550, color: colors.text, fontSize: typography.body },
  id: {
    ...ellipsis,
    display: "block",
    padding: 0,
    marginTop: 1,
    maxWidth: "100%",
    width: "22ch",
    backgroundColor: "transparent",
    borderWidth: 0,
    color: { default: colors.muted, ":hover": colors.accent },
    textAlign: "left",
    fontFamily: typography.monoFamily,
    fontSize: typography.small,
    cursor: "pointer",
    outlineColor: colors.focus,
    outlineOffset: 2,
    borderRadius: radii.sm,
    "::after": { content: '""', position: "absolute", inset: 0 }
  },
  queue: { display: { default: "table-cell", "@media (max-width: 1000px)": "none" }, width: "17%" },
  status: {
    width: { default: 153, [tablet]: 130, "@media (max-width: 720px)": "auto" },
    textAlign: { default: "left", "@media (max-width: 720px)": "right" }
  },
  resolution: { fontSize: typography.small, marginTop: 3 },
  attempts: {
    width: { default: 90, [tablet]: 72, "@media (max-width: 720px)": "auto" },
    gridColumn: "2",
    gridRow: "2",
    textAlign: { default: "center", "@media (max-width: 720px)": "right" }
  },
  mobile: { display: { default: "none", "@media (max-width: 720px)": "inline" } },
  updated: {
    width: { default: 166, [tablet]: 146, "@media (max-width: 720px)": "auto" },
    position: "relative",
    gridRow: "2",
    gridColumn: "1"
  },
  failure: { display: { default: "table-cell", "@media (max-width: 720px)": "none" } },
  hasFailure: {
    display: { default: "table-cell", "@media (max-width: 720px)": "block" },
    gridColumn: "1 / -1",
    paddingBottom: { default: 10, "@media (max-width: 720px)": 6 }
  },
  reason: { display: "block", lineHeight: 1.4, color: colors.text },
  code: { ...ellipsis, fontSize: typography.small, color: colors.muted, fontFamily: typography.monoFamily }
})
