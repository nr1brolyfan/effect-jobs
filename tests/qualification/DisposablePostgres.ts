import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import * as Schema from "effect/Schema"

const docker = (...args: string[]) =>
  execFileSync("docker", args, {
    encoding: "utf8",
    timeout: 15_000,
    stdio: ["ignore", "pipe", "pipe"]
  }).trim()

const decodeImage = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({ Id: Schema.String, RepoDigests: Schema.Array(Schema.String).pipe(Schema.NullOr) })
  )
)

export const inspectImage = (image: string) =>
  decodeImage(
    docker("image", "inspect", "--format", '{"Id":{{json .Id}},"RepoDigests":{{json .RepoDigests}}}', image)
  )

const decodeOwner = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      Id: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
      Labels: Schema.Record(Schema.String, Schema.String)
    })
  )
)

const decodeBinding = Schema.decodeUnknownSync(
  Schema.Struct({
    "5432/tcp": Schema.Tuple([
      Schema.Struct({
        HostIp: Schema.Literal("127.0.0.1"),
        HostPort: Schema.String.check(Schema.isPattern(/^[1-9]\d{0,4}$/))
      })
    ])
  }),
  { onExcessProperty: "error" }
)

export const verifyBinding = (ports: unknown) => {
  const binding = decodeBinding(ports)
  assert(Number(binding["5432/tcp"][0].HostPort) <= 65535)

  return binding
}

export const verifyOwner = (
  labels: Readonly<Record<string, string>>,
  expected: Readonly<Record<string, string>>
) => {
  assert(Object.keys(expected).length > 0)

  for (const [key, value] of Object.entries(expected)) {
    assert(value && labels[key] === value, "Refusing foreign PostgreSQL container")
  }
}

// Keep the name as a fallback for a lost `create` response. Once known, only
// the full ID is usable. Inspect ownership separately so cleanup still works
// before start, when no network port is bound yet.
export const container = (
  name: string,
  labels: Readonly<Record<string, string>>,
  storage: "volume" | "tmpfs" = "volume"
) => {
  let id: string | undefined

  const inspect = () => {
    const owner = decodeOwner(
      docker("inspect", "--format", '{"Id":{{json .Id}},"Labels":{{json .Config.Labels}}}', id ?? name)
    )

    if (id !== undefined) {
      assert.equal(owner.Id, id)
    }

    verifyOwner(owner.Labels, labels)

    return owner.Id
  }

  return {
    get id() {
      return id
    },
    start: (image: string, environment: string, metadata = inspectImage(image)) => {
      assert.equal(id, undefined)

      id = docker(
        "create",
        "--pull=never",
        "--name",
        name,
        ...Object.entries(labels).flatMap((entry) => ["--label", entry.join("=")]),
        "--publish",
        "127.0.0.1::5432",
        "--cpus",
        "2",
        "--memory",
        "1g",
        "--shm-size",
        "256m",
        ...(storage === "tmpfs" ? ["--tmpfs", "/var/lib/postgresql/data:rw"] : []),
        "--env-file",
        environment,
        image
      )

      docker("start", inspect())
      assert.equal(docker("inspect", "--format", "{{.Image}}", id), metadata.Id)

      const ports = verifyBinding(
        JSON.parse(docker("inspect", "--format", "{{json .NetworkSettings.Ports}}", id))
      )

      return { id, image: metadata, ports, port: Number(ports["5432/tcp"][0].HostPort) }
    },
    remove: () => {
      let owned

      try {
        owned = inspect()
      } catch (error) {
        if (
          error instanceof Error &&
          "status" in error &&
          error.status === 1 &&
          "stderr" in error &&
          /No such (object|container)/.test(String(error.stderr))
        ) {
          return
        }

        throw error
      }

      docker("rm", "--force", "--volumes", owned)
      assert.equal(docker("ps", "--all", "--no-trunc", "--filter", `id=${owned}`, "--format", "{{.ID}}"), "")
    }
  }
}
