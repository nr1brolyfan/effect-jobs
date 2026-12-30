import { execFileSync } from "node:child_process"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as MutableRef from "effect/MutableRef"
import * as Option from "effect/Option"
import * as Record from "effect/Record"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Str from "effect/String"
import { assert } from "vitest"

const validated = <A>(result: Result.Result<A, Schema.SchemaError>) =>
  Result.match(result, {
    onFailure: (error): never => {
      // oxlint-disable-next-line effect-jobs/no-throw -- Synchronous qualification callers receive the original schema error.
      throw error
    },
    onSuccess: (value) => value
  })

const docker = (...args: string[]) =>
  Str.trim(
    execFileSync("docker", args, {
      encoding: "utf8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"]
    })
  )

const decodeImage = Schema.decodeResult(
  Schema.fromJsonString(
    Schema.Struct({ Id: Schema.String, RepoDigests: Schema.Array(Schema.String).pipe(Schema.NullOr) })
  )
)

export const inspectImage = (image: string) =>
  validated(
    decodeImage(
      docker("image", "inspect", "--format", '{"Id":{{json .Id}},"RepoDigests":{{json .RepoDigests}}}', image)
    )
  )

const decodeOwner = Schema.decodeResult(
  Schema.fromJsonString(
    Schema.Struct({
      Id: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
      Labels: Schema.Record(Schema.String, Schema.String)
    })
  )
)

const decodeBinding = Schema.decodeUnknownResult(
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
  const binding = validated(decodeBinding(ports))
  assert(Number(binding["5432/tcp"][0].HostPort) <= 65535)

  return binding
}

export const verifyOwner = (
  labels: Readonly<Record<string, string>>,
  expected: Readonly<Record<string, string>>
) => {
  assert(Record.keys(expected).length > 0)

  Array.forEach(Record.toEntries(expected), ([key, value]) => {
    assert(value && labels[key] === value, "Refusing foreign PostgreSQL container")
  })
}

// Keep the name as a fallback for a lost `create` response. Once known, only
// the full ID is usable. Inspect ownership separately so cleanup still works
// before start, when no network port is bound yet.
export const container = (
  name: string,
  labels: Readonly<Record<string, string>>,
  storage: "volume" | "tmpfs" | "profiled-tmpfs" = "volume"
) => {
  const created = MutableRef.make<string | undefined>(undefined)

  const inspect = () => {
    const id = MutableRef.get(created)

    const owner = validated(
      decodeOwner(
        docker("inspect", "--format", '{"Id":{{json .Id}},"Labels":{{json .Config.Labels}}}', id ?? name)
      )
    )

    Option.map(Option.fromNullishOr(id), (known) => assert.strictEqual(owner.Id, known))

    verifyOwner(owner.Labels, labels)

    return owner.Id
  }

  return {
    get id() {
      return MutableRef.get(created)
    },
    start: (image: string, environment: string, metadata = inspectImage(image)) => {
      assert.strictEqual(MutableRef.get(created), undefined)

      const id = docker(
        "create",
        "--pull=never",
        "--name",
        name,
        ...Array.flatMap(Record.toEntries(labels), (entry) => ["--label", Array.join(entry, "=")]),
        "--publish",
        "127.0.0.1::5432",
        "--cpus",
        "2",
        "--memory",
        "1g",
        "--shm-size",
        "256m",
        ...Boolean.match(storage !== "volume", {
          onTrue: () => ["--tmpfs", "/var/lib/postgresql/data:rw"],
          onFalse: () => []
        }),
        "--env-file",
        environment,
        image,
        ...Boolean.match(storage === "profiled-tmpfs", {
          onTrue: () => [
            "postgres",
            "-c",
            "shared_preload_libraries=pg_stat_statements",
            "-c",
            "pg_stat_statements.track_planning=on",
            "-c",
            "track_io_timing=on"
          ],
          onFalse: () => []
        })
      )

      MutableRef.set(created, id)
      docker("start", inspect())
      assert.strictEqual(docker("inspect", "--format", "{{.Image}}", id), metadata.Id)

      const ports = verifyBinding(
        validated(
          Schema.decodeResult(Schema.fromJsonString(Schema.Unknown))(
            docker("inspect", "--format", "{{json .NetworkSettings.Ports}}", id)
          )
        )
      )

      return { id, image: metadata, ports, port: Number(ports["5432/tcp"][0].HostPort) }
    },
    remove: () => {
      return Result.match(Result.try(inspect), {
        onFailure: (error) =>
          Boolean.match(
            error instanceof Error &&
              "status" in error &&
              error.status === 1 &&
              "stderr" in error &&
              /No such (object|container)/.test(String(error.stderr)),
            {
              onTrue: () => undefined,
              onFalse: () => {
                // oxlint-disable-next-line effect-jobs/no-throw -- Synchronous Docker cleanup must propagate all original inspection errors except missing containers.
                throw error
              }
            }
          ),
        onSuccess: (owned) => {
          docker("rm", "--force", "--volumes", owned)

          assert.strictEqual(
            docker("ps", "--all", "--no-trunc", "--filter", `id=${owned}`, "--format", "{{.ID}}"),
            ""
          )
        }
      })
    }
  }
}
