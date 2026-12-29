import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    pool: process.versions["bun"] ? "threads" : "forks",
    include: process.versions["bun"]
      ? ["tests/postgresql/*.integration.ts"]
      : ["tests/postgresql/*.integration.ts", "tests/integration/worker-crash/*.integration.ts"],
    fileParallelism: false,
    testTimeout: 45_000,
    hookTimeout: 60_000
  }
})
