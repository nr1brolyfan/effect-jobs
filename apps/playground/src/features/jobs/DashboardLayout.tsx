import * as stylex from "@stylexjs/stylex"
import type { ReactNode } from "react"
import { Icon } from "../../ui/Primitives.js"
import { layout } from "./Dashboard.stylex.js"
import { classes } from "./DashboardClasses.js"

export const DashboardLayout = (props: {
  readonly demo: boolean
  readonly session: ReactNode
  readonly actions: ReactNode
  readonly children: ReactNode
}) => (
  <div {...classes("jobs-app", layout.app)}>
    <header {...stylex.props(layout.topbar)}>
      <div {...stylex.props(layout.brand)}>
        <span {...stylex.props(layout.mark)}>
          <Icon name="layers" size={20} />
        </span>
        effect-jobs
        <span {...stylex.props(layout.environment)}>
          {props.demo ? "Demo · Read only" : "Private sandbox"}
        </span>
      </div>
      {props.session}
    </header>
    <div {...stylex.props(layout.header)}>
      <h1 {...stylex.props(layout.title)}>Background Jobs</h1>
      {props.actions}
    </div>
    {props.children}
  </div>
)
