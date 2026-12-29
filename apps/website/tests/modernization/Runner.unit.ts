import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { test } from "vitest"
import { runQualification } from "./Runner.js"

test("ordinary child exits retain numeric status and both output streams", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "qualification-exit-"))
  const name = `runner-exit-${randomUUID()}`
  const log = resolve("apps/website/dist/evidence/test-continuation", `${name}.log`)

  try {
    const entry = resolve(directory, "exit.mjs")
    await writeFile(entry, 'console.log("out"); console.error("err"); process.exitCode = 1')

    assert.deepEqual(await runQualification(name, entry), {
      exitCode: 1,
      stdout: "out\n",
      stderr: "err\n"
    })

    assert.equal(await readFile(log, "utf8"), "out\nerr\n")
  } finally {
    await rm(log, { force: true })
    await rm(directory, { recursive: true, force: true })
  }
})

test("timeout and spawn failures identify the child and leave actionable logs", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "qualification-infrastructure-"))
  const name = `runner-infrastructure-${randomUUID()}`
  const log = resolve("apps/website/dist/evidence/test-continuation", `${name}.log`)

  try {
    const entry = resolve(directory, "hang.mjs")
    await writeFile(entry, 'console.log("started"); console.error("waiting"); setInterval(() => {}, 1_000)')
    const timeout = 1_000
    const timedOut = `${name}: ${process.execPath} ${entry}: timed out after ${timeout} ms (sent SIGTERM); see ${log}`

    await assert.rejects(runQualification(name, entry, process.env, { timeout }), (error: Error) => {
      assert.equal(error.message, timedOut)
      assert(error.cause instanceof Error && "signal" in error.cause)
      assert.equal(error.cause.signal, "SIGTERM")

      return true
    })

    const timeoutLog = await readFile(log, "utf8")
    assert(timeoutLog.includes(timedOut))
    assert(timeoutLog.endsWith("started\nwaiting\n"))

    const executable = resolve(directory, "missing-node")
    const spawnFailed = `${name}: ${executable} ${entry}: ENOENT; see ${log}`

    await assert.rejects(runQualification(name, entry, process.env, { executable }), (error: Error) => {
      assert.equal(error.message, spawnFailed)
      assert(error.cause instanceof Error && "code" in error.cause)
      assert.equal(error.cause.code, "ENOENT")

      return true
    })

    assert((await readFile(log, "utf8")).includes(spawnFailed))
  } finally {
    await rm(log, { force: true })
    await rm(directory, { recursive: true, force: true })
  }
})
