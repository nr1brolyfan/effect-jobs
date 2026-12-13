import * as stylex from "@stylexjs/stylex"

// Keep browser observation hooks independent of compiled StyleX class names.
export const classes = (name: string, ...styles: stylex.StyleXStyles[]) => {
  const props = stylex.props(...styles)

  return { ...props, className: [name, props.className].filter(Boolean).join(" ") }
}
