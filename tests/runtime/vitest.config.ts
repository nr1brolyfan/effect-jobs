import * as Boolean from "effect/Boolean"
import { defineConfig } from "vitest/config"
export default defineConfig({
  test: {
    ...Boolean.match(!!process.versions["bun"], {
      onTrue: () => ({ pool: "threads" as const, include: ["tests/runtime/*.runtime.ts"] }),
      onFalse: () => ({ pool: "forks" as const, include: ["tests/runtime/Postgres.runtime.ts"] })
    }),

    fileParallelism: false,
    testTimeout: 45_000,
    hookTimeout: 60_000
  }
})
