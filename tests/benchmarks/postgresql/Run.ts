import "../../postgresql/Source.ts"
import { Effect } from "effect"
import { plan } from "./Support.ts"

const options = plan(process.argv.slice(2))
console.log(JSON.stringify(options))

if (options.run) {
  const { workload } = await import("./Workload.ts")
  const report = await Effect.runPromise(workload(options))
  console.log(JSON.stringify(report))
}
