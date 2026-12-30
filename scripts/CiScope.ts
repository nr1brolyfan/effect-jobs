import { execFileSync } from "node:child_process"
import { appendFileSync } from "node:fs"

// The changes job runs immediately after checkout, before dependencies are installed.
const applications = ["playground", "native", "website", "landing"] as const
type Suite = (typeof applications)[number] | "core" | "lifecycle"
interface Selection {
  readonly suites: Suite[]
  readonly postgresql: boolean
  readonly sqlite: boolean
}

const select = (suites: readonly Suite[], postgresql = false, sqlite = false): Selection => ({
  suites: [...suites],
  postgresql,
  sqlite
})

const complete = select(applications, true, true)

const rules: ReadonlyArray<readonly [RegExp, Selection]> = [
  [/^(README|CHANGELOG)\.md$/, select([])],
  // The dashboard browser fixture also visits the local playground guide.
  [/^apps\/website\/src\/content\/docs\/playground\.mdx$/, select(["website", "playground"])],
  [/^apps\/website\/src\/content\/docs\//, select(["website"])],
  [/^apps\/website\/src\/(pages\/index\.astro$|components\/landing\/)/, select(["website", "landing"])],
  [/^apps\/(playground\/src|website\/tests\/ui)\//, select(["playground"])],
  [/^src\/(Postgres|drizzle\/PostgresTables)\.ts$/, select(applications, true)],
  [/^src\/(Sqlite|drizzle\/SqliteTables)\.ts$/, select(applications, false, true)]
]

const combine = (left: Selection, right: Selection): Selection => ({
  suites: [...new Set([...left.suites, ...right.suites])],
  postgresql: left.postgresql || right.postgresql,
  sqlite: left.sqlite || right.sqlite
})

// An unknown path restores the whole PR matrix, including both database drivers.
export const scope = (paths: readonly string[], full = false) => {
  const core = select(["core"])

  // oxlint-disable-next-line effect-jobs/no-if -- The CI selector runs before Effect is installed.
  if (full) {
    return combine(combine(core, complete), select(["lifecycle"]))
  }

  // oxlint-disable-next-line effect-jobs/no-if -- The CI selector runs before Effect is installed.
  if (paths.length === 0) {
    return combine(core, complete)
  }

  // oxlint-disable-next-line effecttsgo/prefer-effect-array -- The changes job runs before dependencies are installed.
  return paths.reduce((selection, path) => {
    // oxlint-disable-next-line effecttsgo/prefer-effect-array -- The changes job runs before dependencies are installed.
    const rule = rules.find(([pattern]) => pattern.test(path))

    return combine(selection, rule?.[1] ?? complete)
  }, core)
}

// The PR checkout is GitHub's test merge. Compare its tree with its first
// parent, including both sides of renames, without an API file-count limit.
const changedPaths = () => {
  const diff = execFileSync("git", ["diff", "--no-renames", "--name-only", "-z", "HEAD^1", "HEAD", "--"], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024
  })

  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The changes job runs before dependencies are installed.
  const paths = diff.split("\0")

  // oxlint-disable-next-line effecttsgo/prefer-effect-array -- The changes job runs before dependencies are installed.
  return paths.filter(Boolean)
}

// oxlint-disable-next-line effect-jobs/no-if -- Node entry point runs before dependencies are installed.
if (import.meta.main) {
  // oxlint-disable-next-line effecttsgo/process-env -- The changes job runs before dependencies are installed.
  const full = process.env["GITHUB_EVENT_NAME"] !== "pull_request"
  // oxlint-disable-next-line effecttsgo/process-env -- Read the Actions output file before dependencies are installed.
  const output = process.env["GITHUB_OUTPUT"]

  // oxlint-disable-next-line effect-jobs/no-if -- Validate the Actions environment before running git without installed dependencies.
  if (!output) {
    // oxlint-disable-next-line effect-jobs/no-throw -- Fail the standalone Node process before dependencies are installed.
    throw new Error("Missing GitHub output path")
  }

  // oxlint-disable-next-line eslint/no-ternary -- Only PR checkouts have a merge parent; Effect is unavailable here.
  const selected = scope(full ? [] : changedPaths(), full)

  // oxlint-disable-next-line effecttsgo/global-console -- The changes job runs before dependencies are installed.
  console.log("CI selection", selected)

  // oxlint-disable-next-line effecttsgo/global-json -- The changes job runs before dependencies are installed.
  const suites = JSON.stringify(selected.suites)

  appendFileSync(output, `suites=${suites}\npostgresql=${selected.postgresql}\nsqlite=${selected.sqlite}\n`)
}
