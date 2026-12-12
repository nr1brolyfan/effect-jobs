import * as Child from "node:child_process"
import * as Crypto from "node:crypto"
import * as Fs from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { publicModules } from "../../../scripts/SourceExports.ts"
import * as Postgres from "../../qualification/DisposablePostgres.ts"
import { parseOptions } from "./Support.ts"

// Stream the complete tracked working-tree/index diff, including changes larger
// than execFileSync's output buffer. Await child close on success, error or abort.
const trackedDiffDigest = (cwd: string, signal: AbortSignal) =>
  new Promise<{ sha256: string; bytes: number }>((resolve, reject) => {
    const hash = Crypto.createHash("sha256")
    let bytes = 0
    let failure: Error | undefined

    const diffProcess = Child.spawn("git", ["diff", "HEAD"], {
      cwd,
      signal,
      timeout: 15000,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "pipe"]
    })

    diffProcess.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length
      hash.update(chunk)
    })

    diffProcess.stderr.resume()

    diffProcess.once("error", (error) => {
      failure = error
    })

    diffProcess.once("close", (code, signal) => {
      if (failure) {
        reject(failure)
      } else if (code !== 0) {
        reject(
          Object.assign(new Error("Tracked diff metadata failed"), {
            status: code,
            signal
          })
        )
      } else {
        resolve({ sha256: hash.digest("hex"), bytes })
      }
    })
  })

const root = fileURLToPath(new URL("../../../", import.meta.url))
const args = process.argv.slice(2)
const options = parseOptions(args)

if (!options.run) {
  console.log(
    JSON.stringify(
      {
        mode: "plan only; --run creates a new disposable database",
        options,
        retention: "90% library default (90 days on this baseline), 10% explicit churn cohort",
        database: "new owned Docker container, random loopback port; no database URL option",
        artifacts: "/tmp/opencode/effect-jobs-soak-<unique>/"
      },
      null,
      2
    )
  )
} else {
  Fs.mkdirSync("/tmp/opencode", { recursive: true })
  const directory = Fs.mkdtempSync("/tmp/opencode/effect-jobs-soak-")
  const token = Crypto.randomUUID()
  const name = `effect-jobs-soak-${token}`
  const environment = join(directory, "postgres.env")
  const privateFile = join(directory, "private.json")
  const password = Crypto.randomBytes(24).toString("hex")
  const container = Postgres.container(name, { "effect-jobs.soak.owner": token })
  let child: Child.ChildProcess | undefined
  let interrupted = false
  let completed = false
  let stage = "build"
  const metadataAbort = new AbortController()

  const preparation = (label: string, command: string, args: string[], cwd: string) => {
    stage = label

    const result = Child.spawnSync(command, args, {
      cwd,
      timeout: 120000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    })

    const output = String(result.stdout ?? "") + String(result.stderr ?? "")
    Fs.writeFileSync(join(directory, `${label}.log`), output.replaceAll(password, "[REDACTED]"))

    if (result.error) {
      throw result.error
    }

    if (result.status !== 0) {
      throw Object.assign(new Error("Preparation failed"), { status: result.status })
    }
  }

  const stop = () => {
    interrupted = true
    metadataAbort.abort()
    child?.kill("SIGTERM")
  }

  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)

  try {
    preparation("build", "bun", ["run", "build"], root)

    // Copy the freshly built library into the isolated application graph. File
    // links would resolve its Schema peer from the source checkout instead.
    preparation(
      "install",
      "npm",
      ["ci", "--ignore-scripts", "--no-audit", "--no-fund"],
      fileURLToPath(new URL("./", import.meta.url))
    )

    stage = "installed-byte-check"
    const installed = fileURLToPath(new URL("node_modules/effect-jobs/", import.meta.url))
    const current = publicModules(JSON.parse(Fs.readFileSync(join(root, "package.json"), "utf8")))

    for (const target of current) {
      const path = target.import

      if (!Fs.readFileSync(join(installed, path)).equals(Fs.readFileSync(join(root, path)))) {
        throw new Error("Installed benchmark library differs from current build")
      }
    }

    if (interrupted) {
      throw new Error("Interrupted")
    }

    stage = "image-inspect"

    const image = Postgres.inspectImage(options.image)
    const hash = (path: string) => Crypto.createHash("sha256").update(Fs.readFileSync(path)).digest("hex")
    stage = "metadata-head"

    const head = Child.execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      timeout: 15000
    }).trim()

    stage = "metadata-tracked-diff"
    const trackedDiff = await trackedDiffDigest(root, metadataAbort.signal)
    stage = "metadata-harness-hashes"

    const harnessHashes = Object.fromEntries(
      [
        "Run",
        "Support",
        "Definitions",
        "Workload",
        "../../qualification/DisposablePostgres",
        "../../../scripts/SourceExports"
      ].map((name) => [name, hash(fileURLToPath(new URL(`${name}.ts`, import.meta.url)))])
    )

    stage = "metadata-runtime-hashes"

    const runtimeHashes = Object.fromEntries(
      [
        "Job",
        "JobProducer",
        "JobGroup",
        "JobApi",
        "JobWorker",
        "JobStorage",
        "JobPolicy",
        "postgresql/PostgreSqlNative",
        "postgresql/internal/Store"
      ].map((name) => [name, hash(join(root, `dist/${name}.js`))])
    )

    stage = "metadata-dependency-lock"
    const dependencyLockSha256 = hash(fileURLToPath(new URL("package-lock.json", import.meta.url)))
    stage = "metadata-write"

    Fs.writeFileSync(
      join(directory, "metadata.json"),
      JSON.stringify(
        {
          options,
          node: process.version,
          head,
          diffSha256: trackedDiff.sha256,
          trackedDiffBytes: trackedDiff.bytes,
          harnessHashes,
          runtimeHashes,
          dependencyLockSha256,
          imageId: image.Id,
          imageDigests: image.RepoDigests,
          limits: { cpus: 2, memoryBytes: 1073741824, sharedMemoryBytes: 268435456 }
        },
        null,
        2
      )
    )

    stage = "container-create"

    Fs.writeFileSync(
      environment,
      `POSTGRES_USER=soak\nPOSTGRES_DB=effect_jobs_soak\nPOSTGRES_PASSWORD=${password}\n`,
      { mode: 0o600 }
    )

    const { port } = container.start(options.image, environment, image)

    if (interrupted) {
      throw new Error("Ownership or interruption")
    }

    Fs.writeFileSync(
      privateFile,
      JSON.stringify({
        args,
        connection: {
          host: "127.0.0.1",
          port,
          user: "soak",
          database: "effect_jobs_soak",
          password
        }
      }),
      { mode: 0o600 }
    )

    stage = "workload"
    console.log(`Owned soak started; artifacts: ${directory}`)

    await new Promise<void>((resolve, reject) => {
      const workload = Child.spawn(
        process.execPath,
        [fileURLToPath(new URL("Workload.ts", import.meta.url)), privateFile],
        {
          cwd: root,
          stdio: ["ignore", "inherit", "inherit"]
        }
      )

      child = workload
      const deadline = (options.durationSeconds + options.drainSeconds + 180) * 1000
      const soft = setTimeout(() => workload.kill("SIGTERM"), deadline)
      const hard = setTimeout(() => workload.kill("SIGKILL"), deadline + 5000)

      const finish = (error?: Error) => {
        clearTimeout(soft)
        clearTimeout(hard)

        if (error) {
          reject(error)
        } else {
          resolve()
        }
      }

      child.once("error", finish)
      child.once("close", (code) => finish(code === 0 ? undefined : new Error("Incomplete workload")))

      if (interrupted) {
        child.kill("SIGTERM")
      }
    })

    completed = !interrupted
  } catch (error) {
    Fs.writeFileSync(
      join(directory, "runner-failure.json"),
      JSON.stringify({
        status: "incomplete",
        stage,
        failureClass: error instanceof Error ? error.name : "Unknown",
        exit:
          error instanceof Error && "status" in error && typeof error.status === "number"
            ? error.status
            : null,
        code: error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : null
      })
    )

    console.error(`Soak incomplete; no capacity claim. Artifacts: ${directory}`)
    process.exitCode = 1
  } finally {
    let removed = false

    try {
      container.remove()
      removed = true
    } catch {
      console.error(`Cleanup incomplete for owned container ${name}`)
      process.exitCode = 1
    }

    for (const path of [environment, privateFile]) {
      try {
        Fs.rmSync(path, { force: true })
      } catch {
        process.exitCode = 1
      }
    }

    Fs.writeFileSync(
      join(directory, "resource.json"),
      JSON.stringify({
        container: container.id ?? name,
        ownedContainerRemoved: removed,
        workloadCompleted: completed
      })
    )

    process.removeListener("SIGINT", stop)
    process.removeListener("SIGTERM", stop)
  }
}
