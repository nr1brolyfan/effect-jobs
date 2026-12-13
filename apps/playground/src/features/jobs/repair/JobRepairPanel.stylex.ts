import * as stylex from "@stylexjs/stylex"
import { colors, spacing, radii, typography } from "../../../ui/Theme.stylex.js"
export const styles = stylex.create({
  panel: {
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: colors.border,
    backgroundColor: colors.surface,
    borderRadius: radii.lg,
    padding: { default: spacing.lg, "@media (max-width: 600px)": spacing.md },
    minWidth: 0,
    overflowWrap: "anywhere"
  },
  actions: { display: "flex", flexWrap: "wrap", gap: spacing.sm },
  backdrop: {
    position: "fixed",
    inset: 0,
    backgroundColor: "rgba(0,0,0,0.6)",
    // Confirmation is also portaled from the quick-details drawer (50/51).
    zIndex: 60
  },
  popup: {
    position: "fixed",
    top: "50%",
    left: "50%",
    transform: "translate(-50%,-50%)",
    width: "min(720px,calc(100vw - 24px))",
    maxHeight: "calc(100dvh - 32px)",
    overflowY: "auto",
    padding: { default: spacing.lg, "@media (max-width: 600px)": spacing.md },
    backgroundColor: colors.surface,
    color: colors.text,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: colors.border,
    borderRadius: radii.md,
    boxSizing: "border-box",
    fontFamily: typography.fontFamily,
    fontSize: typography.body,
    zIndex: 61
  },
  form: { display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: spacing.md },
  replacement: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    gap: spacing.md,
    paddingBottom: spacing.md,
    borderBottomColor: colors.border,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    fontSize: typography.secondary,
    overflowWrap: "anywhere"
  },
  toolbar: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacing.sm
  },
  fields: {
    display: "grid",
    gridTemplateColumns: { default: "1.5fr 1fr 1fr", "@media (max-width: 580px)": "minmax(0, 1fr)" },
    gap: spacing.sm
  },
  editor: {
    fontFamily: "monospace",
    minHeight: "180px",
    maxWidth: "100%",
    resize: "vertical"
  },
  explanation: { color: colors.muted, fontSize: "13px", lineHeight: 1.5 },
  changes: {
    padding: 0,
    margin: 0,
    listStyle: "none",
    color: colors.completed,
    display: "flex",
    gap: spacing.md,
    flexWrap: "wrap",
    maxHeight: "140px",
    overflowY: "auto",
    fontFamily: "monospace",
    fontSize: "12px"
  },
  heading: { fontSize: "16px", marginTop: 0, marginBottom: spacing.md },
  error: { color: colors.dead, fontSize: "13px" }
})
