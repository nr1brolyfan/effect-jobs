import "./styles/Jobs.css"
import { createElement } from "react"
import { createRoot } from "react-dom/client"
import { Dashboard } from "./features/jobs/Dashboard.js"

const container = document.getElementById("jobs")

if (container) {
  createRoot(container).render(createElement(Dashboard, { demo: location.pathname !== "/jobs" }))
}
