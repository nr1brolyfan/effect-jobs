import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

export default defineConfig({
  resolve: {
    // Source fixtures and library must share the same Schema runtime. Installed
    // consumers qualify their own independently resolved graph separately.
    dedupe: ["effect"],
    alias: {
      pg: fileURLToPath(new URL("../../node_modules/pg/lib/index.js", import.meta.url)),
      "drizzle-orm/pg-core": fileURLToPath(
        new URL("./node_modules/drizzle-orm/pg-core/index.js", import.meta.url)
      ),
      "drizzle-orm/postgres/effect": fileURLToPath(
        new URL("./node_modules/drizzle-orm/postgres/effect.js", import.meta.url)
      ),
      "drizzle-orm/effect-postgres": fileURLToPath(
        new URL("./node_modules/drizzle-orm/effect-postgres/index.js", import.meta.url)
      ),
      "drizzle-orm": fileURLToPath(new URL("./node_modules/drizzle-orm/index.js", import.meta.url))
    }
  },
  test: {
    // Bun 1.4.2 does not implement the IPC channel.unref used by Vitest 5 forks.
    pool: process.versions.bun ? "threads" : "forks",
    include: [
      "tests/postgresql/**/*.test.ts",
      "tests/qualification/d6-pg/qualification.test.ts",
      "apps/playground-worker/tests/**/*.pg.test.ts",
      "apps/playground-worker/tests/demo/Publication.test.ts"
    ],
    // Backend and D6 revoke/restore database-wide PUBLIC TEMP privileges.
    fileParallelism: false
  }
})
