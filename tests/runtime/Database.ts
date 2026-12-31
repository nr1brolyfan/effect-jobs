import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"
import * as Disposable from "../qualification/DisposablePostgres.ts"

/** Do not read DATABASE_URL. Only hand out credentials for the verified, loopback-only child. */
const start = (storage: "tmpfs" | "profiled-tmpfs") => {
  const instance = randomUUID()
  const directory = mkdtempSync(join(tmpdir(), "effect-jobs-runtime-"))
  const credentials = join(directory, "postgres.env")
  const password = randomUUID()

  const database = Disposable.container(
    `effect-jobs-${instance}`,
    { "effect-jobs.instance": instance },
    storage
  )

  // The CLI and standalone fixtures acquire and release this resource synchronously.
  const unwrap = <A>(result: Result.Result<A, unknown>) =>
    Result.match(result, {
      onSuccess: (value) => value,
      onFailure: (error) => {
        // oxlint-disable-next-line effect-jobs/no-throw -- Propagate the original driver error to synchronous fixture callers.
        throw error
      }
    })

  const close = () => {
    const removed = Result.try(() => database.remove())
    rmSync(directory, { recursive: true, force: true })
    unwrap(removed)
  }

  const started = Result.try(() => {
    writeFileSync(credentials, `POSTGRES_PASSWORD=${password}\n`, { mode: 0o600 })
    const info = database.start("postgres:16.15-alpine", credentials)
    rmSync(credentials)

    const url = Redacted.make(`postgres://postgres:${password}@127.0.0.1:${info.port}/postgres`)

    const childUrl = () => Redacted.value(url)

    return {
      url,
      // Isolated fixture installations have independent Redacted registries.
      childUrl,
      port: info.port,
      close
    }
  })

  return unwrap(
    Result.mapError(started, (error) => {
      close()

      return error
    })
  )
}

export const postgres = () => start("tmpfs")
export const profiled = () => start("profiled-tmpfs")
