import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { publicModules } from "../../../../scripts/SourceExports.mjs"
// Finite installed/source contract + owned real PG qualification of the order example.
const root = resolve(import.meta.dirname, "../../../..")
const sources = join(root, "apps/website/examples/docs/orders")
const scratch = join(root, ".toolchain/order-tutorial")
mkdirSync(scratch, { recursive: true })
const work = mkdtempSync(join(scratch, "run-"))
const hash = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex")
const hashes = () =>
  Object.fromEntries(
    readdirSync(sources, { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts") || f.endsWith(".json"))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map((f) => [f, hash(readFileSync(join(sources, f)))])
  )
const receipt: {
  sourceHashes: Record<string, string>
  results: Array<{ name: string; status: number | null; error?: string | undefined }>
  limitations: string
  node?: string
  qualificationHashes?: Record<string, string>
  archiveSha256?: string
  postgresImage?: string
  status?: string
  sourceUnchanged?: boolean
} = {
  node: process.version,
  sourceHashes: hashes(),
  qualificationHashes: Object.fromEntries(
    ["Qualify.ts", "PostgreSql.ts", "Bindings.ts", "Negative.ts.txt"].map((file) => [
      file,
      hash(readFileSync(join(import.meta.dirname, file)))
    ])
  ),
  results: [],
  limitations:
    "Synthetic local mail and PDF stand-in only; post-durable-COMMIT injected acknowledgement loss, not network/server crash. Supported native dependencies use approved skipLibCheck:true; no foreign declaration-C PASS."
}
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
    timeout: 180_000,
    maxBuffer: 16 * 1024 * 1024
  })
  writeFileSync(join(work, `${name}.log`), (result.stdout ?? "") + (result.stderr ?? ""))
  receipt.results.push({ name, status: result.status, error: result.error?.message })
  if (required) {
    assert.equal(result.status, 0, `${name} failed; see ${join(work, `${name}.log`)}`)
  }
  console.log(
    `${name} ${result.status === 0 ? "PASS" : "FAIL (unwaived; continuing independent gates)"}`
  )
  return result.stdout.trim()
}
let container: string | undefined
let consumer: string | undefined
const failures: unknown[] = []
try {
  assert.equal(process.version, "v24.15.0")
  assert.equal(run("bun-version", "bun", ["--version"]), "1.4.2")
  const suppliedArchive = process.env.EFFECT_JOBS_ARCHIVE
  if (!suppliedArchive) {
    run("build", "bun", ["run", "build"])
    run("pack", "npm", ["pack", "--ignore-scripts", "--pack-destination", work])
  }
  const archive = suppliedArchive
    ? resolve(suppliedArchive)
    : join(
        work,
        readdirSync(work).find((file) => file.endsWith(".tgz"))!
      )
  assert(statSync(archive).isFile(), "Qualification requires a package archive file")
  receipt.archiveSha256 = hash(readFileSync(archive))
  run(
    "source-diagnostics",
    "node",
    [
      "node_modules/typescript/bin/tsc",
      "-p",
      "apps/website/examples/docs/orders/tsconfig.json",
      "--noEmit"
    ],
    root,
    {},
    false
  )
  writeFileSync(
    join(work, "tsconfig.source.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        exactOptionalPropertyTypes: true,
        noUncheckedIndexedAccess: true,
        verbatimModuleSyntax: true,
        skipLibCheck: true,
        noEmit: true,
        paths: {
          ...Object.fromEntries(
            publicModules(
              JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
            ).map((module) => [
              module.subpath === "." ? "effect-jobs" : `effect-jobs/${module.name}`,
              [join(root, module.source)]
            ])
          ),
          "drizzle-orm": [join(root, "node_modules/drizzle-orm/index.d.ts")],
          "drizzle-orm/*": [join(root, "node_modules/drizzle-orm/*/index.d.ts")]
        }
      },
      include: [join(sources, "**/*.ts")]
    })
  )
  run("source-types", "node", [
    "node_modules/typescript/bin/tsc",
    "-p",
    join(work, "tsconfig.source.json")
  ])
  consumer = mkdtempSync(join(tmpdir(), "effect-jobs-order-consumer-"))
  for (const entry of ["apps", "packages", "package.json", "tsconfig.json"]) {
    cpSync(join(sources, entry), join(consumer, entry), { recursive: true })
  }
  run(
    "install",
    "npm",
    [
      "install",
      "--package-lock-only",
      "--save-exact",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      archive
    ],
    consumer
  )
  run(
    "install-frozen",
    "npm",
    ["ci", "--ignore-scripts", "--no-audit", "--no-fund"],
    consumer
  )
  run("peers", "npm", ["ls", "--all"], consumer)
  const lock = readFileSync(join(consumer, "package-lock.json"), "utf8")
  writeFileSync(join(work, "consumer-package-lock.json"), lock)
  assert.deepEqual(
    Object.keys(JSON.parse(lock).packages).filter((path) =>
      path.endsWith("node_modules/effect")
    ),
    ["node_modules/effect"],
    "The installed example and package must share one Effect runtime"
  )
  run("installed-build", "npm", ["run", "build"], consumer)

  cpSync(join(import.meta.dirname, "Negative.ts.txt"), join(consumer, "Negative.ts"))
  writeFileSync(
    join(consumer, "tsconfig.qualification.json"),
    JSON.stringify({
      extends: "./tsconfig.json",
      include: ["apps/**/*.ts", "packages/**/*.ts", "Negative.ts"]
    })
  )
  run(
    "installed-types",
    "node",
    ["node_modules/typescript/bin/tsc", "-p", "tsconfig.qualification.json", "--noEmit"],
    consumer
  )
  for (const fixture of ["PostgreSql.ts", "Bindings.ts"]) {
    writeFileSync(
      join(consumer, fixture),
      readFileSync(join(import.meta.dirname, fixture), "utf8").replaceAll(
        '"../../examples/docs/orders/',
        '"./dist/'
      )
    )
  }
  // Loader records the actual transitive runtime graph, not just source import names.
  writeFileSync(
    join(consumer, "ImportLoader.mjs"),
    `import { appendFileSync } from 'node:fs'; export async function resolve(specifier, context, next) { const result = await next(specifier, context); appendFileSync(process.env.ORDER_IMPORT_LOG, result.url + '\\n'); return result; }`
  )
  const importGraph = (name: string, module: string) => {
    const importLog = join(work, `${name}.graph.log`)
    run(
      name,
      "node",
      [
        "--experimental-loader",
        "./ImportLoader.mjs",
        "--input-type=module",
        "-e",
        `await import(${JSON.stringify(module)})`
      ],
      consumer,
      { ORDER_IMPORT_LOG: importLog }
    )
    return readFileSync(importLog, "utf8")
  }
  const graph = importGraph(
    "producer-imports",
    "./dist/apps/api/src/orders/PlaceOrderWithInvoice.js"
  )
  assert(
    !/\/apps\/worker\/|SyntheticMail|SendConfirmation|NodeRuntime/.test(graph),
    "Producer must not load consumer/mail/runtime composition"
  )
  assert.doesNotMatch(
    importGraph("producer-startup-imports", "./dist/apps/api/src/main.js"),
    /\/apps\/worker\/|SyntheticMail|SendConfirmation/
  )
  assert.doesNotMatch(
    importGraph("worker-startup-imports", "./dist/apps/worker/src/main.js"),
    /\/apps\/api\//
  )
  assert.doesNotMatch(
    importGraph(
      "invoice-handler-imports",
      "./dist/apps/worker/src/orders/jobs/SendInvoice.js"
    ),
    /SendConfirmation/
  )
  assert.doesNotMatch(
    importGraph(
      "mail-provider-imports",
      "./dist/apps/worker/src/orders/SyntheticMail.js"
    ),
    /\/jobs\/(?:SendConfirmation|EmailCodes)\.js/
  )
  const startDatabase = (runtime: string) => {
    container = run(`pg-${runtime}-start`, "docker", [
      "run",
      "--rm",
      "-d",
      "--label",
      "project=52ccc13e-4995-4a3f-be37-6f4cf6bebe3e",
      "--label",
      "issue=UPVE-2612",
      "--label",
      "owner=order-tutorial-qualification",
      "-e",
      "POSTGRES_HOST_AUTH_METHOD=trust",
      "-p",
      "127.0.0.1::5432",
      "postgres:17"
    ])
    assert.match(container, /^[a-f0-9]{64}$/)
    receipt.postgresImage = run(`pg-${runtime}-image`, "docker", [
      "inspect",
      "--format",
      "{{.Image}}",
      container
    ])
    const port = run(`pg-${runtime}-port`, "docker", ["port", container, "5432/tcp"])
      .split(":")
      .at(-1)!
    let ready = false
    for (let i = 0; i < 100; i++) {
      if (
        spawnSync(
          "docker",
          ["exec", container, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"],
          { timeout: 2000, stdio: "ignore" }
        ).status === 0
      ) {
        ready = true
        break
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
    }
    assert(ready)
    return port
  }
  for (const runtime of ["node", "bun"]) {
    if (container) {
      run("pg-node-stop", "docker", ["stop", container])
      container = undefined
    }
    const port = startDatabase(runtime)
    run(`postgresql-${runtime}`, runtime, ["PostgreSql.ts"], consumer, {
      DOCS_TEST_PG_PORT: port
    })
  }
} catch (error) {
  failures.push(error)
} finally {
  if (container) {
    try {
      run("pg-stop", "docker", ["stop", container])
    } catch (error) {
      failures.push(error)
    }
  }
  if (consumer) {
    try {
      rmSync(consumer, { recursive: true, force: true })
      receipt.results.push({ name: "consumer-cleanup", status: 0 })
    } catch (error) {
      receipt.results.push({ name: "consumer-cleanup", status: 1 })
      failures.push(error)
    }
  }
  try {
    receipt.sourceUnchanged =
      JSON.stringify(receipt.sourceHashes) === JSON.stringify(hashes())
    assert(receipt.sourceUnchanged)
  } catch (error) {
    failures.push(error)
  }
  receipt.status =
    failures.length === 0 && receipt.results.every((r) => r.status === 0)
      ? "PASS"
      : "INCOMPLETE"
  writeFileSync(join(work, "receipt.json"), JSON.stringify(receipt, null, 2) + "\n")
  console.log(`Evidence: ${work}`)
}
if (failures.length === 1) {
  throw failures[0]
}
if (failures.length > 1) {
  throw new AggregateError(failures, "Order qualification failed")
}
if (receipt.status !== "PASS") {
  process.exitCode = 1
}
