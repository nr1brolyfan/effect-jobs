import * as stylex from "@stylexjs/stylex"
import { colors, spacing, typography } from "../../../ui/Theme.stylex.js"

const enter = stylex.keyframes({
  from: { transform: "scale(0.985)", opacity: 0 },
  to: { transform: "scale(1)", opacity: 1 }
})

export const styles = stylex.create({
  backdrop: {
    position: "fixed",
    inset: 0,
    backgroundColor: "rgb(0 0 0 / 55%)",
    zIndex: 50
  },
  drawer: {
    position: "fixed",
    top: 0,
    bottom: 0,
    right: 0,
    width: "min(100%, 680px)",
    transformOrigin: "right center",
    animationName: enter,
    animationDuration: { default: "180ms", "@media (prefers-reduced-motion: reduce)": "0s" },
    animationTimingFunction: "cubic-bezier(0.22, 1, 0.36, 1)",
    boxShadow: "-20px 0 56px rgb(0 0 0 / 28%)",
    scrollPaddingTop: 72,
    boxSizing: "border-box",
    overflowY: "auto",
    overscrollBehavior: "contain",
    backgroundColor: colors.canvas,
    color: colors.text,
    fontFamily: typography.fontFamily,
    fontSize: typography.body,
    paddingInline: { default: spacing.lg, "@media (max-width: 480px)": spacing.md },
    paddingBottom: spacing.lg,
    lineHeight: 1.5,
    borderLeftWidth: "1px",
    borderLeftStyle: "solid",
    borderLeftColor: colors.border,
    zIndex: 51,
    outlineStyle: { default: "none", ":focus-visible": "solid" },
    outlineWidth: "2px",
    outlineColor: colors.focus,
    overflowWrap: "anywhere"
  },
  header: {
    position: "sticky",
    top: 0,
    zIndex: 1,
    backgroundColor: colors.canvas,
    borderBottomColor: colors.border,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    paddingBlock: spacing.sm,
    display: "flex",
    alignItems: "center",
    gap: spacing.xs
  },
  close: { order: 1 },
  arrow: { display: { default: "inline-flex", "@media (max-width: 360px)": "none" } },
  title: {
    margin: 0,
    marginRight: "auto",
    fontSize: typography.body,
    fontWeight: 500,
    color: colors.muted,
    lineHeight: 1.3
  },
  identity: { marginBlock: spacing.lg },
  content: { display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: spacing.md, minWidth: 0 }
})
