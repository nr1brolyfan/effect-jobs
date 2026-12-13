import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { mkdtempSync } from "node:fs"
import { chromium, expect } from "@playwright/test"
import { SQL } from "bun"
import { Effect } from "effect"
import { database } from "../../../../tests/postgresql/QualificationDatabase.ts"
import { serve } from "../../hosting/Server.ts"

const owner = randomUUID()

const resource = database({
  directory: mkdtempSync("/tmp/opencode/public-demo-"),
  name: `effect-jobs-public-${owner}`,
  labels: {
    owner,
    project: "52ccc13e-4995-4a3f-be37-6f4cf6bebe3e",
    issue: "public-demo",
    deadline: new Date(Date.now() + 300_000).toISOString()
  },
  image: "postgres:16.15-alpine",
  storage: "tmpfs",
  user: "demo"
})

const key = () => randomBytes(32).toString("hex")

const run = Effect.gen(function* () {
  const db = yield* Effect.promise(() => resource.start(() => false))

  const initialize = () =>
    Bun.spawnSync({
      cmd: [process.execPath, "--no-env-file", "apps/playground-worker/hosting/Main.ts", "init"],
      env: { PATH: process.env.PATH, DEMO_DATABASE_URL: db.url },
      stderr: "pipe"
    })

  assert.equal(initialize().exitCode, 0)
  assert.equal(initialize().exitCode, 1)
  const service = new URL(db.url)
  service.username = "demo_runtime"
  service.password = key()

  yield* Effect.acquireUseRelease(
    Effect.sync(() => new SQL(db.url)),
    (sql) =>
      Effect.tryPromise(() =>
        sql
          .unsafe(`
      CREATE ROLE demo_runtime LOGIN PASSWORD '${service.password}';
      GRANT USAGE ON SCHEMA effect_jobs_demo TO demo_runtime;
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA effect_jobs_demo TO demo_runtime;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA effect_jobs_demo TO demo_runtime;
    `)
          .simple()
      ),
    (sql) => Effect.promise(() => sql.close())
  )

  const config = {
    schema: "effect_jobs_demo",
    connectionString: service.href,
    encryptionKey: key(),
    fingerprintKey: key(),
    cursorKey: key()
  }

  const inspect = (previous?: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* serve(config, true)
        const origin = `http://127.0.0.1:${server.port}`

        const browser = yield* Effect.acquireRelease(
          Effect.promise(() => chromium.launch()),
          (instance) => Effect.promise(() => instance.close())
        )

        return yield* Effect.promise(async () => {
          const page = await browser.newPage()
          const errors: string[] = []
          const frames: string[] = []

          page.on("pageerror", (error) => errors.push(error.message))

          page.on("websocket", (socket) =>
            socket.on("framereceived", (frame) => frames.push(String(frame.payload)))
          )

          await page.goto(origin)
          await expect(page).toHaveURL(origin + "/demo")
          await expect(page.locator('[data-connection="connected"]')).toBeVisible({ timeout: 45_000 })
          const rows = page.locator("button[data-job-id]")
          await expect(rows.first()).toBeVisible()
          const id = previous ?? (await rows.first().innerText())
          const search = page.getByLabel("Search by job, order or customer ID")
          await search.fill(id)
          await search.press("Enter")
          await expect(rows).toHaveCount(1)
          await page.getByRole("button", { name: id, exact: true }).click()
          await page.getByRole("button", { name: "Open full details" }).click()
          await expect(page.getByRole("heading", { name: "Job details", exact: true })).toBeVisible()
          await page.reload()
          await expect(page.getByRole("heading", { name: "Job details", exact: true })).toBeVisible()

          await expect
            .poll(() => frames.some((frame) => frame.includes('"invalidate"')), { timeout: 12_000 })
            .toBe(true)

          assert.deepEqual(errors, [])

          for (const path of [
            "/jobs",
            "/api/jobs",
            "/api/sandbox",
            "/api/demo/control",
            "/.env",
            "/Client.js.map"
          ]) {
            assert.equal((await page.request.get(origin + path)).status(), 404)
          }

          for (const path of [
            "/api/sandbox/issue",
            "/api/demo/jobs",
            "/api/jobs/repair",
            "/api/demo/scenarios"
          ]) {
            assert.equal((await page.request.post(origin + path)).status(), 404)
          }

          assert.equal(
            (
              await page.request.get(origin + "/api/demo/changes", {
                headers: { Origin: "https://other.invalid", Upgrade: "websocket" }
              })
            ).status(),
            400
          )

          return id
        })
      })
    )

  const id = yield* inspect()
  yield* inspect(id)
})

await Effect.runPromise(run.pipe(Effect.ensuring(Effect.sync(() => resource.remove()))))
assert(resource.privateConfigRemoved)
console.log("PASS: public demo seed, reads, live updates, deep links, private denial and restart")
