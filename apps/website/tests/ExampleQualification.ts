import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdtempSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { database } from "../../../tests/postgresql/QualificationDatabase.ts"

const root = resolve(import.meta.dirname, "../../..")

export const commands = (work: string, timeout: number, maxBuffer: number) => {
  const results: Array<{ name: string; status: number | null; error?: string }> = []

  const run = (
    name: string,
    command: string,
    args: string[],
    cwd = root,
    env: NodeJS.ProcessEnv = {},
    required = true
  ) => {
    const result = spawnSync(command, args, {
      cwd,
      env: { ...process.env, ...env },
      encoding: "utf8",
      timeout,
      maxBuffer
    })

    results.push({
      name,
      status: result.status,
      ...(result.error ? { error: result.error.message } : {})
    })

    const output = (result.stdout ?? "") + (result.stderr ?? "")
    const log = join(work, `${name}.log`)
    writeFileSync(log, env.PGPASSWORD ? output.replaceAll(env.PGPASSWORD, "[REDACTED]") : output)

    if (result.error) {
      throw new Error(`${name} could not complete; see ${log}`, { cause: result.error })
    }

    if (required) {
      assert.equal(result.status, 0, `${name} failed; see ${log}`)
    }

    console.log(`${name} ${result.status === 0 ? "PASS" : "FAIL (unwaived; continuing independent gates)"}`)

    return result.stdout.trim()
  }

  // Every entrypoint and runtime must start from a fresh public schema.
  const postgres = async (label: string, runtime: string, program: string, consumer: string) => {
    const owner = randomUUID()
    const directory = mkdtempSync(join(work, `${label}-`))

    const pg = database({
      name: `docs-${owner}`,
      directory,
      image: "postgres:17",
      user: "postgres",
      database: "postgres",
      storage: "volume",
      labels: {
        project: "52ccc13e-4995-4a3f-be37-6f4cf6bebe3e",
        issue: "UPVE-2612",
        owner,
        deadline: new Date(Date.now() + timeout + 120_000).toISOString()
      }
    })

    try {
      const connection = await pg.start(() => false)
      const url = new URL(connection.url)
      run(label, runtime, [program], consumer, { DOCS_TEST_PG_PORT: url.port, PGPASSWORD: url.password })

      return connection.imageId
    } finally {
      pg.remove()
      assert(pg.privateConfigRemoved)
      results.push({ name: `${label}-cleanup`, status: 0 })
    }
  }

  return { run, results, postgres }
}
