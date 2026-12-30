import * as Boolean from "effect/Boolean"
import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    ...Boolean.match(!!process.versions["bun"], {
      onTrue: () => ({ pool: "threads" as const, include: ["tests/postgresql/*.integration.ts"] }),
      onFalse: () => ({
        pool: "forks" as const,
        include: ["tests/postgresql/*.integration.ts", "tests/integration/worker-crash/*.integration.ts"]
      })
    }),
    fileParallelism: false,
    testTimeout: 45_000,
    hookTimeout: 60_000
  }
})
