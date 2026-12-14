// Finite host/resource qualification. Run with the pinned Node release.
import assert from "node:assert/strict"
import { createHook } from "node:async_hooks"
import { execFile } from "node:child_process"
import { mkdir, writeFile, readdir } from "node:fs/promises"
import { resolve } from "node:path"
import { promisify } from "node:util"

const evidence = resolve(".toolchain/test-continuation")
await mkdir(evidence, { recursive: true })

if (!process.argv.includes("--child")) {
  const directory = "apps/website/tests/modernization"

  const files = (await readdir(directory))
    .filter((file) => /\.(?:unit\.ts|e2e\.ts|browser\.tsx)$/.test(file))
    .sort()

  // The original 24 tests at 32b68b1 must share one three-project host.
  const original = [
    "Browser.e2e.ts",
    "Dashboard.e2e.ts",
    "Details.e2e.ts",
    "Docs.unit.ts",
    "Extraction.unit.ts",
    "Field.browser.tsx",
    "FormAtoms.browser.tsx",
    "Installed.e2e.ts",
    "StaticAssets.unit.ts",
    "StatsChart.unit.ts",
    "Theme.unit.ts"
  ]

  // Only the adapter wave added at 6eabbea has separate full host lifetimes.
  const laterAdapters = [
    "DateTime.e2e.ts",
    "RepairAdapters.e2e.ts",
    "RetainedAdapters.e2e.ts",
    "RetainedComponents.e2e.ts",
    "SiteAdapters.e2e.ts"
  ]

  for (const file of [...original, ...laterAdapters]) {
    assert(files.includes(file), `Missing registered provider test module: ${file}`)
  }

  const smoke = process.argv.includes("--smoke")

  const groups = smoke
    ? [["Theme.unit.ts", "Field.browser.tsx", "DateTime.e2e.ts"]]
    : [files.filter((file) => !laterAdapters.includes(file)), ...laterAdapters.map((file) => [file])]

  const partitions = groups.map((group) => group.map((file) => `${directory}/${file}`))

  const results = []

  for (const [index, partition] of partitions.entries()) {
    const started = performance.now()
    let stdout = ""
    let stderr = ""
    let exitCode: number | null = 0
    let termination: string | null = null

    try {
      const result = await promisify(execFile)(
        process.execPath,
        [import.meta.filename, "--child", ...partition],
        {
          timeout: 120_000,
          maxBuffer: 16 * 1024 * 1024
        }
      )

      stdout = result.stdout
      stderr = result.stderr
    } catch (caught) {
      const error = caught as Error & {
        stdout?: string
        stderr?: string
        code?: number | string | null
        signal?: string | null
        killed?: boolean
      }

      stdout = error.stdout ?? ""
      stderr = error.stderr ?? ""
      exitCode = typeof error.code === "number" ? error.code : null

      if (error.killed || error.signal || exitCode === null) {
        termination = error.message
      }
    }

    await writeFile(resolve(evidence, `provider-partition-${index}.log`), stdout + stderr)

    results.push({
      partition,
      elapsedMillis: Math.round(performance.now() - started),
      exitCode,
      termination,
      resourcesReleased: stdout.includes("PROVIDER_RESOURCES_RELEASED"),
      closeWarning: /close timed out|error during close/.test(stdout + stderr)
    })
  }

  await writeFile(resolve(evidence, "provider-partitions.json"), JSON.stringify(results, null, 2) + "\n")

  assert(
    results.every(
      (result) => result.termination === null && result.resourcesReleased && !result.closeWarning
    ),
    "Every complete partition must close resources and exit naturally within the unchanged bound"
  )

  console.log(
    `All three projects, ${smoke ? "smoke" : "every test file"}: explicit close, resource absence and natural child exit PASS`
  )

  assert(
    results.every((result) => result.exitCode === 0),
    "Test failures remain failures; inspect provider-partitions.json"
  )
} else {
  const timers = new Map<number, { readonly hasRef: () => boolean }>()

  const hook = createHook({
    init(id, type, _trigger, resource: unknown) {
      if (type === "Timeout") {
        timers.set(id, resource as { readonly hasRef: () => boolean })
      }
    },
    destroy(id) {
      timers.delete(id)
    }
  }).enable()

  const { createVitest } = await import("vitest/node")

  const host = await createVitest("test", {
    run: true,
    project: ["website-unit", "website-browser", "website-e2e"],
    reporters: ["default"]
  })

  let failure: unknown
  const selectedFiles = process.argv.slice(process.argv.indexOf("--child") + 1)
  assert(selectedFiles.length > 0)

  try {
    const result = await host.start(selectedFiles)

    assert.deepEqual(
      result.testModules.map((module) => module.moduleId).sort(),
      selectedFiles.map((file) => resolve(file)).sort(),
      "Every selected test module must execute"
    )

    assert.deepEqual(result.unhandledErrors, [])

    for (const module of result.testModules) {
      assert.equal(module.state(), "passed", module.moduleId)
      const tests = [...module.children.allTests()]
      assert(tests.length > 0, `No tests ran in ${module.moduleId}`)

      for (const test of tests) {
        assert.equal(test.result().state, "passed", `${module.moduleId}: ${test.fullName}`)
      }
    }

    assert.equal(process.exitCode ?? 0, 0)
  } catch (error) {
    failure = error
  } finally {
    await host.close()
  }

  // Two event-loop turns let native close/destroy callbacks complete. No timeout,
  // force-exit, GC, unref or framework warning suppression participates.
  await new Promise<void>((done) => setImmediate(done))
  await new Promise<void>((done) => setImmediate(done))
  const resources = process.getActiveResourcesInfo().filter((type) => type !== "PipeWrap")
  assert.deepEqual(resources, [])
  assert.equal([...timers.values()].filter((timer) => timer.hasRef()).length, 0)
  hook.disable()

  await writeFile(
    resolve(evidence, `provider-resources-${process.pid}.json`),
    JSON.stringify({ resources, referencedTimers: 0, node: process.version }, null, 2) + "\n"
  )

  console.log("PROVIDER_RESOURCES_RELEASED")

  if (failure !== undefined) {
    throw failure
  }
}
