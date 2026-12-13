import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import pg from "pg"
import * as Postgres from "../qualification/DisposablePostgres.ts"
import { readQualificationResource } from "../qualification/Resource.ts"

// Both source and installed D6 suites consume the same verified resource
// record and private file formats. The caller supplies a fresh directory.
export const database = (options: {
  directory: string
  image: string
  user: string
  database?: string
  name: string
  storage: "volume" | "tmpfs"
  labels: { project: string; owner: string; issue: string; deadline: string }
}) => {
  const { directory, labels, user } = options
  const container = Postgres.container(options.name, labels, options.storage)
  const environment = join(directory, "postgres.env")
  const config = join(directory, "private-config.json")
  const password = randomBytes(32).toString("hex")
  const database = options.database ?? "effect_jobs_d6"
  const privateFiles: string[] = []

  const writePrivate = (path: string, data: string) => {
    const fd = fs.openSync(path, "wx", 0o600)
    privateFiles.push(path)

    try {
      fs.writeFileSync(fd, data)
    } finally {
      fs.closeSync(fd)
    }
  }

  return {
    get id() {
      return container.id
    },
    get privateConfigRemoved() {
      return privateFiles.every((path) => !fs.existsSync(path))
    },
    start: async (interrupted: () => boolean) => {
      writePrivate(
        environment,
        `POSTGRES_USER=${user}\nPOSTGRES_DB=${database}\nPOSTGRES_PASSWORD=${password}\n`
      )

      const actual = container.start(options.image, environment)

      fs.writeFileSync(
        join(directory, "ownership.json"),
        JSON.stringify({
          container_id: actual.id,
          labels,
          deadline: labels.deadline,
          image: actual.image.Id,
          ports: actual.ports
        }),
        { flag: "wx" }
      )

      const ownership = readQualificationResource(directory)

      const connection = {
        host: "127.0.0.1",
        port: Number(ownership.ports["5432/tcp"][0].HostPort),
        user,
        database,
        password
      }

      writePrivate(config, JSON.stringify(connection))
      const deadline = Date.now() + 30_000

      for (;;) {
        assert(!interrupted(), "PostgreSQL qualification interrupted")
        // Exercise the same host mapping as the suites, not a local Unix socket.
        const client = new pg.Client({ ...connection, connectionTimeoutMillis: 1000, query_timeout: 1000 })

        try {
          await client.connect()
          await client.query("SELECT 1")

          return {
            imageId: actual.image.Id,
            env: {
              D6_RESOURCE_DIRECTORY: directory,
              OPERATORS_PG_CONFIG_FILE: config,
              CREATION_TIME_PRIVATE_CONFIG: config
            },
            url: `postgres://${user}:${password}@${connection.host}:${connection.port}/${database}`,
            redact: (text: string) => text.replaceAll(password, "[REDACTED]")
          }
        } catch {
          assert(Date.now() < deadline, "PostgreSQL startup deadline")
          await delay(100)
        } finally {
          await client.end()
        }
      }
    },
    remove: () => {
      try {
        container.remove()
      } finally {
        for (const path of privateFiles) {
          fs.rmSync(path, { force: true })
        }
      }
    }
  }
}
