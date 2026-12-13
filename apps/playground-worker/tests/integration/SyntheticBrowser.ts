import assert from "node:assert/strict"
import { SyntheticExportPayload } from "@effect-jobs/playground-contracts/ScenarioPayloads"
import type { BrowserContext } from "@playwright/test"
import * as Schema from "effect/Schema"

const decodePayload = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))
export const isSynthetic = Schema.is(SyntheticExportPayload)

export const payload = (bytes: Buffer) => {
  const value = decodePayload(bytes.toString("utf8"))
  assert(isSynthetic(value))

  return value
}

export const postFor = async (context: BrowserContext, origin: string) => {
  const token = (await context.cookies()).find((cookie) => cookie.name.includes("csrf"))?.value
  assert(token)

  return async (path: string, body?: Record<string, unknown>, status = 200): Promise<unknown> => {
    const response = await context.request.post(origin + path, {
      headers: {
        Origin: origin,
        "X-Playground-CSRF": token,
        "Content-Type": "application/json"
      },
      data: body
    })

    assert.equal(response.status(), status)

    return response.json()
  }
}
