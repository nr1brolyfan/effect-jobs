import { execFileSync } from "node:child_process"

execFileSync("bun", ["--no-env-file", `${import.meta.dirname}/Runtime.ts`], { stdio: "inherit" })
