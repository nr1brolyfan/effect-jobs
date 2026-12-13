import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import * as Schema from "effect/Schema"

const Labels = Schema.Record(Schema.String, Schema.String)

export type QualificationResource = typeof QualificationResource.Type

const QualificationResource = Schema.Struct({
  container_id: Schema.String,
  deadline: Schema.String,
  image: Schema.String,
  labels: Labels,
  ports: Schema.Struct({
    "5432/tcp": Schema.Tuple([
      Schema.Struct({ HostIp: Schema.Literal("127.0.0.1"), HostPort: Schema.String })
    ])
  })
})

const decodeResource = Schema.decodeSync(Schema.fromJsonString(QualificationResource), {
  onExcessProperty: "error"
})

const decodeContainer = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      Id: Schema.String,
      Image: Schema.String,
      State: Schema.Struct({ Running: Schema.Boolean }),
      Config: Schema.Struct({ Labels }),
      NetworkSettings: Schema.Struct({ Ports: Schema.JsonObject })
    })
  )
)

// Test tooling only. Validate the exact disposable resource before reading secrets.
export const readQualificationResource = (directory: string) => {
  const record = decodeResource(readFileSync(join(directory, "ownership.json"), "utf8"))
  assert.match(record.container_id, /^[a-f0-9]{64}$/)
  assert.equal(record.labels.project, "52ccc13e-4995-4a3f-be37-6f4cf6bebe3e")
  assert.equal(record.labels.deadline, record.deadline)
  assert(record.labels.issue && record.labels.owner)
  assert(Date.now() < Date.parse(record.deadline) - 60000, "PG resource deadline")

  const port = record.ports["5432/tcp"][0].HostPort
  assert(/^[1-9]\d{0,4}$/.test(port) && Number(port) <= 65535, "Invalid loopback port")

  const actual = decodeContainer(
    execFileSync("docker", ["inspect", "--format", "{{json .}}", record.container_id], {
      encoding: "utf8",
      timeout: 10000
    })
  )

  assert.equal(actual.Id, record.container_id)
  assert.equal(actual.Image, record.image)
  assert.equal(actual.State.Running, true)

  for (const [key, value] of Object.entries(record.labels)) {
    assert.equal(actual.Config.Labels[key], value)
  }

  assert.deepEqual(actual.NetworkSettings.Ports, record.ports)

  return record
}
