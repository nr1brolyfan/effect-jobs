// Adapted from shadcn-cssinjs (MIT); see Primitives.LICENSE and Primitives.md.
import { Popover as BasePopover } from "@base-ui/react/popover"
import * as stylex from "@stylexjs/stylex"
import * as Bool from "effect/Boolean"
import { forwardRef } from "react"
import { stateClasses } from "./ClassNames.ts"
import { styles } from "./Popover.stylex.ts"
import { styles as controls } from "./Primitives.stylex.ts"

export const Root = BasePopover.Root
export const Portal = BasePopover.Portal
export const Title = BasePopover.Title
export const Description = BasePopover.Description
export type RootProps = BasePopover.Root.Props
export type TriggerProps = BasePopover.Trigger.Props & {
  readonly variant?: "default" | "timestamp"
}
export type PortalProps = BasePopover.Portal.Props
export type PositionerProps = BasePopover.Positioner.Props
export type PopupProps = BasePopover.Popup.Props
export type CloseProps = BasePopover.Close.Props

export const Trigger = forwardRef<HTMLButtonElement, TriggerProps>(function Trigger(inputProps, ref) {
  const { className, variant = "default", ...props } = inputProps

  return (
    <BasePopover.Trigger
      {...props}
      ref={ref}
      className={(state) =>
        stateClasses(
          // Timestamp callers supply one complete StyleX result, without button defaults.
          Bool.match(variant === "default", {
            onTrue: () => stylex.props(controls.button, controls.ghost).className,
            onFalse: () => undefined
          }),
          className,
          state
        )
      }
    />
  )
})

export const Positioner = forwardRef<HTMLDivElement, PositionerProps>(function Positioner(inputProps, ref) {
  const { className, sideOffset = 8, ...props } = inputProps

  return (
    <BasePopover.Positioner
      {...props}
      ref={ref}
      sideOffset={sideOffset}
      className={(state) => stateClasses(stylex.props(styles.positioner).className, className, state)}
    />
  )
})

export const Popup = forwardRef<HTMLDivElement, PopupProps>(function Popup(inputProps, ref) {
  const { className, ...props } = inputProps

  return (
    <BasePopover.Popup
      {...props}
      ref={ref}
      className={(state) => stateClasses(stylex.props(styles.popup).className, className, state)}
    />
  )
})

export const Close = forwardRef<HTMLButtonElement, CloseProps>(function Close(inputProps, ref) {
  const { className, ...props } = inputProps

  return (
    <BasePopover.Close
      {...props}
      ref={ref}
      className={(state) =>
        stateClasses(stylex.props(controls.button, controls.secondary).className, className, state)
      }
    />
  )
})
