import * as stylex from "@stylexjs/stylex"
import { colors, radii, typography } from "../../ui/Theme.stylex.js"

const rule = { borderBottomColor: colors.border, borderBottomStyle: "solid", borderBottomWidth: 1 } as const
const ellipsis = { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } as const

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
    padding: "9px 14px",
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
    padding: { default: "10px 14px", "@media (max-width: 720px)": 0 },
    overflowWrap: "anywhere",
    color: colors.muted
  },
  identity: {
    width: { default: "24%", "@media (max-width: 1000px)": "31%", "@media (max-width: 720px)": "100%" }
  },
  title: { display: "flex", alignItems: "center", gap: 12, minWidth: 0 },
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
  queue: { display: { default: "table-cell", "@media (max-width: 720px)": "none" }, width: "21%" },
  status: {
    width: { default: 153, "@media (max-width: 720px)": "auto" },
    textAlign: { default: "left", "@media (max-width: 720px)": "right" }
  },
  resolution: { fontSize: typography.small, marginTop: 3 },
  attempts: {
    width: { default: 90, "@media (max-width: 720px)": "auto" },
    gridColumn: "2",
    gridRow: "2",
    textAlign: { default: "center", "@media (max-width: 720px)": "right" }
  },
  mobile: { display: { default: "none", "@media (max-width: 720px)": "inline" } },
  updated: {
    width: { default: 166, "@media (max-width: 720px)": "auto" },
    position: "relative",
    gridRow: "2",
    gridColumn: "1"
  },
  failure: { display: { default: "table-cell", "@media (max-width: 1000px)": "none" } },
  code: { ...ellipsis, display: "block", fontSize: typography.small, fontFamily: typography.monoFamily }
})
