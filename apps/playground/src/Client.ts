import "./styles/Jobs.css"
import { Option } from "effect"
import { createElement } from "react"
import { createRoot } from "react-dom/client"
import { Dashboard } from "./features/jobs/Dashboard.js"

Option.match(Option.fromNullishOr(document.getElementById("jobs")), {
  onNone: () => undefined,
  onSome: (container) =>
    createRoot(container).render(createElement(Dashboard, { demo: location.pathname !== "/jobs" }))
})
