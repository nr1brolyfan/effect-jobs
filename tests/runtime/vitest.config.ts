import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    pool: process.versions["bun"] ? "threads" : "forks",
    include: process.versions["bun"] ? ["tests/runtime/*.runtime.ts"] : ["tests/runtime/Postgres.runtime.ts"],
    fileParallelism: false,
    testTimeout: 45_000,
    hookTimeout: 60_000
  }
})
