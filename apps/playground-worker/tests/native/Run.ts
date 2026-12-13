// Real local Alchemy applications. Each profile owns its PostgreSQL, stage and evidence.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { once } from "node:events"
import * as fs from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import * as Schema from "effect/Schema"
import { database } from "../../../../tests/postgresql/QualificationDatabase.ts"
import { reservePort } from "../integration/Local.ts"

const cwd = import.meta.dirname
const root = resolve(cwd, "../../../..")
const base = resolve(process.env.NATIVE_EVIDENCE_DIRECTORY ?? join(root, ".toolchain/native-phase-b"))
const image = "postgres:16.15-alpine@sha256:721873c34ceb9f8d8fc265984940dc982404c105f19ad51be9fdc5970a6080ea"

const profiles = {
  "--application": "Application",
  "--public": "Public",
  "--observation": "Observation",
  "--concurrency": "Concurrency"
}

const args = process.argv.slice(2)

const profile = Schema.decodeUnknownSync(
  Schema.Literals(["--application", "--public", "--observation", "--concurrency", "--all"])
)(args[0] ?? "--application")

assert(args.length <= 1)
assert(!fs.existsSync(join(cwd, ".env")), "Refuse private dotenv in native fixture cwd")
const digest = (path: string) => createHash("sha256").update(fs.readFileSync(path)).digest("hex")

const sourceHashes = () =>
  Object.fromEntries(
    fs
      .globSync(
        [
          "apps/playground-worker/src/**/*.ts",
          "apps/playground-worker/tests/native/*.ts",
          "apps/playground-worker/tests/native/tsconfig.json",
          "apps/playground-worker/tests/integration/OwnedProcesses.py",
          "apps/playground-worker/tests/integration/Local.ts",
          "bun.lock"
        ],
        { cwd: root }
      )
      .sort()
      .map((path) => [path, digest(join(root, path))])
  )

let interrupted = false

const interrupt = () => {
  interrupted = true
}

process.on("SIGINT", interrupt)
process.on("SIGTERM", interrupt)

const run = async (test: string) => {
  assert(!interrupted, "Native qualification interrupted")
  const stage = "native_" + randomBytes(8).toString("hex")
  const directory = profile === "--all" ? join(base, test) : base
  fs.mkdirSync(directory, { recursive: true })
  const resource = fs.mkdtempSync(join(directory, "resource-"))

  const pg = database({
    directory: resource,
    image,
    user: "native_application",
    name: "native-" + stage,
    storage: "tmpfs",
    labels: {
      project: "52ccc13e-4995-4a3f-be37-6f4cf6bebe3e",
      owner: stage,
      issue: "UPVE-2768",
      deadline: new Date(Date.now() + 360_000).toISOString()
    }
  })

  const receipt = {
    image,
    stage,
    test,
    resource,
    startedAt: new Date().toISOString(),
    status: "FAIL",
    sourceHashes: sourceHashes(),
    sourceStable: false,
    failureMarkerAbsentFromLogs: false,
    httpClosedAfterAwaitedDestroy: false,
    testExit: null as number | null,
    cleanup: { absentVerified: false, privateConfigRemoved: false },
    nativeArtifactHashes: {} as Record<string, string>
  }

  const record = () =>
    fs.writeFileSync(
      join(directory, "receipt.json"),
      JSON.stringify({ ...receipt, containerId: pg.id }, null, 2) + "\n"
    )

  try {
    const connection = await pg.start(() => interrupted)
    record()
    const port = await reservePort()
    const assets = join(directory, "assets")
    fs.mkdirSync(assets, { recursive: true })
    fs.writeFileSync(join(assets, "native-ready"), "native application ready")

    for (const reserved of ["jobs.html", "demo.html", "api.html", "api", "demo/foreign"]) {
      const path = join(assets, reserved)
      fs.mkdirSync(dirname(path), { recursive: true })
      fs.writeFileSync(path, "reserved native asset must remain hidden")
    }

    const keys = {
      ENCRYPTION_KEY: randomBytes(32).toString("hex"),
      FINGERPRINT_KEY: randomBytes(32).toString("hex"),
      CURSOR_KEY: randomBytes(32).toString("hex")
    }

    const child = spawn(
      "python3",
      [
        join(cwd, "../integration/OwnedProcesses.py"),
        "240",
        join(resource, "processes.json"),
        "bun",
        "test",
        `./${test}.test.ts`
      ],
      {
        cwd,
        env: {
          PATH: process.env.PATH,
          HOME: resource,
          NATIVE_EVIDENCE_DIRECTORY: directory,
          PG_connectionString: connection.url,
          SCHEMA: "native_application",
          ORIGIN: `http://127.0.0.1:${port}`,
          LOCAL_PREVIEW: "true",
          LOCAL_PRIVATE: String(test !== "Public"),
          ASSET_DIRECTORY: assets,
          ALCHEMY_TEST_DEV: "1",
          ALCHEMY_TEST_STAGE: stage,
          ...keys
        }
      }
    )

    const chunks: Buffer[] = []
    const collect = (chunk: Buffer) => chunks.push(chunk)
    child.stdout.on("data", collect)
    child.stderr.on("data", collect)
    await once(child, "close")
    receipt.testExit = child.exitCode
    let text = connection.redact(Buffer.concat(chunks).toString("utf8"))

    for (const key of Object.values(keys)) {
      text = text.replaceAll(key, "[REDACTED]")
    }

    fs.writeFileSync(join(directory, "application.log"), text)
    receipt.failureMarkerAbsentFromLogs = !text.includes("native-sensitive-marker")
    assert(receipt.failureMarkerAbsentFromLogs, "Native callback exposed internal failure marker")
    await reservePort(port)
    receipt.httpClosedAfterAwaitedDestroy = true
    assert.deepEqual(sourceHashes(), receipt.sourceHashes)
    receipt.sourceStable = true

    for (const path of fs.globSync(`.alchemy/bundles/*${stage}*/*`, { cwd })) {
      const file = join(cwd, path)

      if (fs.statSync(file).isFile()) {
        receipt.nativeArtifactHashes[relative(cwd, file)] = digest(file)
      }
    }

    assert(!interrupted, "Native qualification interrupted")
    assert.equal(child.exitCode, 0, `Native ${test} failed; see ${directory}/application.log`)
    assert(Object.keys(receipt.nativeArtifactHashes).length > 0, "Missing local Alchemy bundles")
    receipt.status = "PASS"
  } finally {
    try {
      pg.remove()
      receipt.cleanup.absentVerified = true
    } finally {
      receipt.cleanup.privateConfigRemoved = pg.privateConfigRemoved

      if (!receipt.cleanup.absentVerified || !pg.privateConfigRemoved) {
        receipt.status = "FAIL"
      }

      Object.assign(receipt, { finishedAt: new Date().toISOString() })
      record()
      console.log(test, receipt.status, directory)
      assert(pg.privateConfigRemoved)
    }
  }
}

for (const test of profile === "--all" ? Object.values(profiles) : [profiles[profile]]) {
  await run(test)
}
