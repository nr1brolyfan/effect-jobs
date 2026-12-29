import { execFile } from "node:child_process"
import { mkdir, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { promisify } from "node:util"

export const childFailure = (error: unknown) => {
  if (!(error instanceof Error)) {
    throw error
  }

  const code = "code" in error ? error.code : undefined
  const signal = "signal" in error ? error.signal : undefined
  const killed = "killed" in error ? error.killed : undefined
  const stdout = "stdout" in error ? error.stdout : ""
  const stderr = "stderr" in error ? error.stderr : ""

  if (
    (code != null && typeof code !== "number" && typeof code !== "string") ||
    (signal != null && typeof signal !== "string") ||
    (killed !== undefined && typeof killed !== "boolean") ||
    typeof stdout !== "string" ||
    typeof stderr !== "string"
  ) {
    throw error
  }

  return { error, code, signal, killed, stdout, stderr }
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
  let failure: ReturnType<typeof childFailure> | undefined

  try {
    output = await execution
  } catch (error) {
    failure = childFailure(error)
    output = failure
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
    const detail = failure === undefined ? "" : `${failure.error.message}\n`
    await writeFile(log, `${message}\n${detail}${stdout}${stderr}`)
    throw new Error(message, { cause: failure?.error })
  }

  await writeFile(log, stdout + stderr)

  return { exitCode, stdout, stderr }
}
