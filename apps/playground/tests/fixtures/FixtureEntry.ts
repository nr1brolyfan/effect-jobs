import "../../src/styles/Jobs.css"
import * as Fixtures from "@effect-jobs/playground-contracts/Fixtures"
import * as Mount from "../../src/features/jobs/Mount.js"
import * as FixtureClient from "./FixtureClient.js"

// Explicit fixture entry for local development only. Registrar must select a real
// transport client for the hosted /jobs page and deliver server-described sandbox.
const root = document.getElementById("jobs")

if (root !== null) {
  Mount.mount(root, FixtureClient.client, Fixtures.sandbox)
}
