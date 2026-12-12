import { Effect } from "effect"
import { Application } from "../server/Services.js"
import * as Http from "../server/HttpApplication.js"
import * as Upgrade from "../server/live/Upgrade.js"
import * as Read from "../server/read/HttpRead.js"
import { JobsRead, PlaygroundError } from "@effect-jobs/playground-contracts/Services"
import * as Manager from "./Manager.js"
import type { Env } from "../Worker.js"
import * as OriginPolicy from "../OriginPolicy.js"

// One statement snapshots both the pointer and the generation's showcase proof.
export const readyCurrent = (schema: string) => Manager.current(schema, true)
export const handle = (
  request: Request,
  env: Env & { readonly LOCAL_PREVIEW?: string }
) =>
  Effect.gen(function* () {
    const url = new URL(request.url)
    const policy = OriginPolicy.make({
      configuredOrigin: env.ORIGIN,
      localPreview: env.LOCAL_PREVIEW === "true"
    })
    if (
      request.url.length > 4096 ||
      policy.resolve(url.origin) === undefined ||
      request.method !== "GET"
    ) {
      return Http.response({ code: "invalid-request" }, 400)
    }
    const sandbox = yield* readyCurrent(env.SCHEMA).pipe(
      Effect.mapError(() => new PlaygroundError({ code: "unavailable" }))
    )
    const access = { sandbox }
    if (url.pathname === "/api/demo") {
      return Http.response(sandbox)
    }
    if (url.pathname === "/api/demo/changes") {
      return yield* Upgrade.upgrade(request, policy, env.LIVE, () =>
        Effect.succeed(sandbox)
      )
    }
    const operations: Record<string, Parameters<typeof Read.handle>[2]> = {
      "/api/demo/jobs": "list",
      "/api/demo/jobs/detail": "detail",
      "/api/demo/jobs/problems": "problems",
      "/api/demo/jobs/history": "history",
      "/api/demo/jobs/related": "related"
    }
    const operation = operations[url.pathname]
    if (!operation) {
      return Http.response({ code: "not-found" }, 404)
    }
    const app = yield* Application
    return yield* Read.handle(access, request, operation).pipe(
      Effect.provideService(JobsRead, app)
    )
  })
