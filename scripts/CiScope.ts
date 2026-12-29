import { execFileSync } from "node:child_process"
import { appendFileSync } from "node:fs"

const applications = ["playground", "native", "website", "landing"] as const
type Suite = (typeof applications)[number] | "core" | "lifecycle"

// Only narrow the checks for known, isolated inputs. An unknown path in a
// mixed change restores the whole PR matrix, including both database drivers.
export const scope = (paths: readonly string[], full = false) => {
  const suites = new Set<Suite>(["core"])
  let postgresql = false
  let sqlite = false

  const allApplications = () => {
    for (const suite of applications) {
      suites.add(suite)
    }
  }

  const all = () => {
    allApplications()
    postgresql = true
    sqlite = true
  }

  if (full || paths.length === 0) {
    all()
  }

  if (full) {
    suites.add("lifecycle")
  }

  for (const path of paths) {
    if (path === "README.md" || path === "CHANGELOG.md") {
      continue
    }

    if (path.startsWith("apps/website/src/content/docs/")) {
      suites.add("website")

      // The dashboard browser fixture also visits the local playground guide.
      if (path === "apps/website/src/content/docs/playground.mdx") {
        suites.add("playground")
      }

      continue
    }

    if (
      path === "apps/website/src/pages/index.astro" ||
      path.startsWith("apps/website/src/components/landing/")
    ) {
      suites.add("website")
      suites.add("landing")
      continue
    }

    if (path.startsWith("apps/playground/src/") || path.startsWith("apps/website/tests/ui/")) {
      suites.add("playground")
      continue
    }

    const pg = path === "src/Postgres.ts" || path === "src/drizzle/PostgresTables.ts"
    const local = path === "src/Sqlite.ts" || path === "src/drizzle/SqliteTables.ts"

    if (pg || local) {
      allApplications()

      postgresql ||= pg
      sqlite ||= local
      continue
    }

    all()
    break
  }

  return { suites: [...suites], postgresql, sqlite }
}

if (import.meta.main) {
  const full = process.env["GITHUB_EVENT_NAME"] !== "pull_request"
  const output = process.env["GITHUB_OUTPUT"]

  if (!output) {
    throw new Error("Missing GitHub output path")
  }

  // The PR checkout is GitHub's test merge. Compare its tree with its first
  // parent, including both sides of renames, without an API file-count limit.
  const paths = full
    ? []
    : execFileSync("git", ["diff", "--no-renames", "--name-only", "-z", "HEAD^1", "HEAD", "--"], {
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024
      })
        .split("\0")
        .filter(Boolean)

  const selected = scope(paths, full)

  console.log("CI selection", selected)

  appendFileSync(
    output,
    `suites=${JSON.stringify(selected.suites)}\npostgresql=${selected.postgresql}\nsqlite=${selected.sqlite}\n`
  )
}
