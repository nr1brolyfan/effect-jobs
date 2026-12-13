import * as stylex from "@stylexjs/stylex"
import { colors, spacing, radii, typography } from "../../../ui/Theme.stylex.js"
export const styles = stylex.create({
  context: { margin: 0, color: colors.muted, fontSize: typography.secondary, lineHeight: 1.55 },
  actions: { display: "flex", flexWrap: "wrap", gap: spacing.sm },
  footer: {
    borderTopStyle: "solid",
    borderTopWidth: 1,
    borderTopColor: colors.border,
    paddingTop: 16,
    marginTop: spacing.xs,
    justifyContent: "flex-end"
  },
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
    borderRadius: radii.lg,
    boxSizing: "border-box",
    fontFamily: typography.fontFamily,
    fontSize: typography.body,
    zIndex: 61
  },
  form: { display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 16 },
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
    fontFamily: typography.monoFamily,
    lineHeight: 1.65,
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
    fontFamily: typography.monoFamily,
    fontSize: typography.secondary
  },
  heading: { fontSize: "19px", letterSpacing: "-0.025em", marginTop: 0, marginBottom: spacing.md },
  error: { color: colors.dead, fontSize: "13px" }
})
