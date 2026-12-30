import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    pool: "forks",
    reporters: ["verbose"],
    include: ["tests/integration/worker-stress/*.integration.ts"],
    testTimeout: 150_000
  }
})
