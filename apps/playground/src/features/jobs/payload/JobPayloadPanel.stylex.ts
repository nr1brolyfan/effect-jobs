import * as stylex from "@stylexjs/stylex"
import { colors, spacing, radii, typography } from "../../../ui/Theme.stylex.js"

export const styles = stylex.create({
  copied: { display: "inline-flex", alignItems: "center", gap: spacing.sm, color: colors.completed },
  note: { color: colors.muted, lineHeight: 1.5, margin: 0 },
  actions: { display: "flex", gap: spacing.sm, flexWrap: "wrap" },
  code: {
    backgroundColor: "#0e1118",
    color: "#b2bfd2",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: colors.border,
    borderRadius: radii.md,
    fontFamily:
      '"Berkeley Mono", "JetBrains Mono", "Cascadia Code", ui-monospace, "SFMono-Regular", Consolas, "Liberation Mono", monospace',
    fontSize: { default: typography.body, "@media (max-width: 500px)": typography.secondary },
    lineHeight: 1.75,
    paddingBlock: 14,
    margin: 0,
    maxHeight: "min(400px, 60dvh)",
    overflow: "auto",
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
    outlineColor: colors.focus,
    outlineOffset: 2,
    scrollbarColor: "#47546b transparent",
    scrollbarWidth: "thin"
  },
  key: { color: "#adbeff" },
  string: { color: "#91e4c4" },
  literal: { color: "#ffc18f" },
  line: {
    display: "grid",
    gridTemplateColumns: "auto minmax(0, 1fr)",
    columnGap: { default: 16, "@media (max-width: 500px)": spacing.sm },
    paddingInlineEnd: spacing.md,
    backgroundColor: { default: "transparent", ":hover": "#161c27" }
  },
  gutter: {
    width: { default: 42, "@media (max-width: 500px)": 32 },
    textAlign: "right",
    paddingInlineEnd: { default: 10, "@media (max-width: 500px)": 6 },
    color: "#8491a8",
    userSelect: "none",
    borderInlineEndColor: "#222a37",
    borderInlineEndStyle: "solid",
    borderInlineEndWidth: 1,
    "::before": { content: "attr(data-line)" }
  },
  form: { display: "grid", gap: spacing.sm },
  unlockRow: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center"
  },
  codeField: { display: "block", flex: "1 1 120px", minWidth: "120px" },
  plaintext: { userSelect: "none" },
  srOnly: {
    position: "absolute",
    width: 1,
    height: 1,
    padding: 0,
    margin: -1,
    overflow: "hidden",
    clipPath: "inset(50%)",
    whiteSpace: "nowrap",
    borderWidth: 0
  }
})
