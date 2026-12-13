import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import * as Schema from "effect/Schema"

const identifier = Schema.String.check(Schema.isPattern(/^[a-z_][a-z0-9_]{0,62}$/))
const secret = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))

const decode = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      host: Schema.Literal("127.0.0.1").pipe(Schema.optionalKey),
      user: identifier,
      database: identifier,
      password: secret,
      port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
      schema: identifier,
      encryptionKey: secret,
      fingerprintKey: secret,
      cursorKey: secret
    })
  )
)

// Only the disposable PostgreSQL launchers supply this file. Never fall back
// to a developer's PG environment or include secret values in diagnostics.
export const readQualificationConfiguration = () => {
  const path = process.env.PLAYGROUND_PRIVATE_CONFIG
  assert(path, "Expected an owned qualification config path")
  const contents = readFileSync(path, "utf8")
  let config

  try {
    config = decode(contents)
  } catch {
    throw new Error("Invalid disposable PostgreSQL configuration")
  }

  return {
    ...config,
    connectionString: `postgres://${config.user}:${config.password}@127.0.0.1:${config.port}/${config.database}`
  }
}
