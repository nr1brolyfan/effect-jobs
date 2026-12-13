import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import * as Postgres from "../../../../tests/qualification/DisposablePostgres.ts"

const image = "postgres:16.15-alpine@sha256:721873c34ceb9f8d8fc265984940dc982404c105f19ad51be9fdc5970a6080ea"
const user = "executor_probe"
const now = () => new Date().toISOString()

export const qualify = async (consumer: string, evidence: string, inputManifestSha256: string) => {
  const expiry = process.env.EXECUTOR_DEADLINE ?? new Date(Date.now() + 600_000).toISOString()
  const deadline = Date.parse(expiry)

  assert(
    /T.*(?:Z|[+-]\d\d:\d\d)$/.test(expiry) && deadline - Date.now() >= 300_000,
    "Insufficient finite resource window"
  )

  const owner = randomUUID()
  const name = `effect-jobs-executor-${owner}`

  const labels = {
    owner,
    task: "UPVE-2533",
    project: "52ccc13e-4995-4a3f-be37-6f4cf6bebe3e",
    expires: expiry
  }

  const container = Postgres.container(name, labels, "tmpfs")
  const environment = join(consumer, "postgres.env")
  const config = join(consumer, "private.json")
  const password = randomBytes(32).toString("hex")
  const commands: { label: string; start: string; end: string; exit: number | null }[] = []

  const receipt: Record<string, unknown> = {
    owner,
    startedAt: now(),
    expiry,
    image,
    storage: "tmpfs; no volume",
    commands,
    inputManifestSha256,
    containerName: name,
    labels,
    status: "FAIL"
  }

  const save = () =>
    fs.writeFileSync(join(evidence, "owned-resource-receipt.json"), JSON.stringify(receipt, null, 2) + "\n")

  const interrupted = () => {
    process.exitCode = 1
  }

  process.once("SIGINT", interrupted)
  process.once("SIGTERM", interrupted)

  try {
    fs.mkdirSync(join(evidence, "cloudflare"))

    fs.writeFileSync(
      environment,
      `POSTGRES_USER=${user}\nPOSTGRES_DB=${user}\nPOSTGRES_PASSWORD=${password}\n`,
      { mode: 0o600, flag: "wx" }
    )

    const { id, ports, port } = container.start(image, environment)
    fs.unlinkSync(environment)

    Object.assign(receipt, {
      containerId: id,
      ports,
      stopHandle: ["docker", "stop", id],
      cleanupHandle: ["docker", "rm", "--force", id]
    })

    save()

    const readyBy = Date.now() + 30_000

    while (
      spawnSync("docker", ["exec", id, "pg_isready", "-h", "127.0.0.1", "-U", user, "-d", user], {
        timeout: 5000
      }).status !== 0
    ) {
      assert(Date.now() < readyBy && !process.exitCode, "PostgreSQL readiness failed")
      await delay(500)
    }

    receipt.readyAt = now()

    fs.writeFileSync(config, JSON.stringify({ user, database: user, password, port }), {
      mode: 0o600,
      flag: "wx"
    })

    for (const profile of ["executor", "cloudflare"]) {
      for (const runtime of ["node", "bun"]) {
        const label = `${profile}-${runtime}`
        const start = now()
        const timeout = Math.min(150_000, deadline - Date.now())
        assert(timeout > 0 && !process.exitCode, "Qualification interrupted or expired")

        const result = spawnSync(runtime, ["dist/playground-worker/tests/execution/Harness.js", profile], {
          cwd: consumer,
          timeout,
          killSignal: "SIGKILL",
          encoding: "utf8",
          env: { ...process.env, EXECUTOR_PRIVATE_CONFIG: config, EXECUTOR_EVIDENCE: evidence }
        })

        commands.push({ label, start, end: now(), exit: result.status })
        receipt[`${label}Gate`] = result.status === 0 ? "PASS" : "FAIL"

        fs.writeFileSync(
          join(evidence, `${label}-pg.log`),
          `${result.stdout ?? ""}${result.stderr ?? ""}`.replaceAll(password, "[redacted]")
        )

        save()
      }
    }

    assert(
      commands.every((command) => command.exit === 0),
      "PostgreSQL qualification failed; see receipts"
    )

    receipt.runtimeChecks = "PASS"
  } finally {
    process.removeListener("SIGINT", interrupted)
    process.removeListener("SIGTERM", interrupted)

    try {
      container.remove()
      receipt.cleanup = { removedId: container.id, absentVerified: true, at: now() }
      receipt.status = receipt.runtimeChecks === "PASS" ? "PASS" : "FAIL"
    } finally {
      fs.rmSync(environment, { force: true })
      fs.rmSync(config, { force: true })
      receipt.privateConfigRemoved = !fs.existsSync(config) && !fs.existsSync(environment)
      receipt.finishedAt = now()
      save()
    }
  }
}
