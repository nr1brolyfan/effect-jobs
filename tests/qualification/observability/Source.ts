export { Job, Jobs } from "../../../src/index.ts"
export * as TestJobs from "../../../src/TestJobs.ts"

export const entry = import.meta.resolve("../../../src/index.ts")
export const testing = import.meta.resolve("../../../src/TestJobs.ts")
