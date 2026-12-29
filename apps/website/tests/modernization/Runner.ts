import { execFile } from "node:child_process"
import { mkdir, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { promisify } from "node:util"

interface ChildFailure extends Error {
  readonly code?: number | string | null
  readonly signal?: string | null
  readonly stdout?: string
  readonly stderr?: string
}

export const runQualification = async (
  name: string,
  entry: string,
  env = process.env,
  options: {
    readonly executable?: string
    readonly timeout?: number
  } = {}
) => {
  const { executable = process.execPath, timeout = 85_000 } = options
  const directory = resolve("apps/website/dist/evidence/test-continuation")
  await mkdir(directory, { recursive: true })
  const log = resolve(directory, `${name}.log`)

  const execution = promisify(execFile)(executable, [entry], {
    env,
    timeout,
    maxBuffer: 32 * 1024 * 1024
  })

  let output: { stdout: string; stderr: string }
  let failure: ChildFailure | undefined

  try {
    output = await execution
  } catch (error) {
    failure = error as ChildFailure

    output = {
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? ""
    }
  }

  const { stdout, stderr } = output
  const exitCode = failure === undefined ? 0 : failure.code

  if (execution.child.killed || typeof exitCode !== "number") {
    const reason =
      typeof exitCode === "string"
        ? exitCode
        : execution.child.killed
          ? `timed out after ${timeout} ms (sent SIGTERM)`
          : `terminated by ${failure?.signal ?? "unknown signal"}`

    const message = `${name}: ${executable} ${entry}: ${reason}; see ${log}`
    const detail = failure === undefined ? "" : `${failure.message}\n`
    await writeFile(log, `${message}\n${detail}${stdout}${stderr}`)
    throw new Error(message, { cause: failure })
  }

  await writeFile(log, stdout + stderr)

  return { exitCode, stdout, stderr }
}
