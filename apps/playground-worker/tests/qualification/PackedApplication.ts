import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import * as fs from "node:fs"
import { basename, join, resolve } from "node:path"
import manifest from "../../../../package.json" with { type: "json" }
import contracts from "../../../../packages/playground-contracts/package.json" with { type: "json" }

const root = resolve(import.meta.dirname, "../../../..")

// Scenario and executor probes share a package graph, but own different runtime lifetimes.
export const prepare = (consumer: string, evidence: string, dependencies: Record<string, string>) => {
  const run = (label: string, command: string, args: string[], cwd = root, env = process.env) => {
    const result = spawnSync(command, args, {
      cwd,
      timeout: 600_000,
      encoding: "utf8",
      env
    })

    fs.writeFileSync(join(evidence, `${label}.log`), (result.stdout ?? "") + (result.stderr ?? ""))
    assert.equal(result.status, 0, `${label} failed; see ${evidence}/${label}.log`)

    return result.stdout
  }

  const archive = process.env.EFFECT_JOBS_ARCHIVE
    ? resolve(process.env.EFFECT_JOBS_ARCHIVE)
    : run("pack", "node", ["scripts/pack-release.ts"], root, {
        ...process.env,
        EFFECT_JOBS_ARTIFACT_DIRECTORY: fs.mkdtempSync(join(evidence, "artifact-"))
      }).trim()

  const inventory = run("inventory", "tar", ["-tzf", archive]).trim().split("\n")
  assert(inventory.includes("package/package.json"))
  assert(!inventory.some((path) => /(?:apps|packages|node_modules)\//.test(path)))
  const dist = inventory.filter((path) => path.startsWith("package/dist/") && !path.endsWith("/"))
  assert(dist.length > 0)

  for (const path of dist) {
    assert(!path.split("/").includes(".."))

    assert.deepEqual(
      execFileSync("tar", ["-xOf", archive, path], { timeout: 60_000 }),
      fs.readFileSync(join(root, path.slice(8))),
      path
    )
  }

  fs.cpSync(join(root, "packages/playground-contracts"), join(consumer, "contracts"), {
    recursive: true,
    filter: (path) => !["node_modules", "qualification"].includes(basename(path))
  })

  const jobs = `file:${archive}`

  fs.writeFileSync(
    join(consumer, "contracts/package.json"),
    JSON.stringify(
      { ...contracts, dependencies: { ...contracts.dependencies, "effect-jobs": jobs } },
      null,
      2
    )
  )

  fs.writeFileSync(
    join(consumer, "package.json"),
    JSON.stringify(
      {
        private: true,
        type: "module",
        dependencies: {
          ...dependencies,
          "effect-jobs": jobs,
          "@effect-jobs/playground-contracts": "file:./contracts",
          effect: manifest.peerDependencies.effect,
          typescript: manifest.devDependencies.typescript,
          "@types/node": manifest.devDependencies["@types/node"]
        }
      },
      null,
      2
    )
  )

  run("install", "npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund"], consumer)
  fs.copyFileSync(join(consumer, "package-lock.json"), join(evidence, "consumer-lock.json"))

  return { archive, run }
}
