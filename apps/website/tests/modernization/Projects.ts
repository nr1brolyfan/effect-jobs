import { createRequire } from "node:module"
import { resolve } from "node:path"
import { unplugin, type UserOptions } from "@stylexjs/unplugin"
import * as Boolean from "effect/Boolean"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import type { UnpluginInstance } from "unplugin"
import type { Plugin } from "vite"
import { defineProject } from "vitest/config"
import type { BrowserProviderOption } from "vitest/node"

const repository = resolve(import.meta.dirname, "../../../..")
const requireWorker = createRequire(resolve(repository, "apps/playground-worker/package.json"))
const testDirectory = "apps/website/tests/modernization"
const stylex: UnpluginInstance<Partial<UserOptions>, false> = unplugin

// StyleX 0.19.1 installs its CSS-update interval in configureServer and
// finalizes it only on httpServer.close. Vitest can create a transform server
// with an HTTP server that never listens and never emits close.
const fixtureStyles = (): Plugin => {
  const plugin: Plugin = stylex.vite({
    dev: false,
    runtimeInjection: false,
    treeshakeCompensation: true,
    unstable_moduleResolution: { type: "commonJS", rootDir: repository }
  })

  const configure = plugin.configureServer

  const configureServer: Plugin["configureServer"] = function (server) {
    return Option.match(
      Option.all({
        http: Option.fromNullishOr(server.httpServer),
        hook: Option.fromNullishOr(configure)
      }),
      {
        onNone: () => undefined,
        onSome: ({ http, hook }) => {
          const handler = Match.value(hook).pipe(
            Match.when({ handler: Match.any }, (entry) => entry.handler),
            Match.orElse((fn) => fn)
          )

          return Boolean.match(http.listening, {
            onTrue: () => handler.call(this, server),
            onFalse: () => {
              http.once("listening", () => {
                // The pinned StyleX hook registers its middleware synchronously.
                void handler.call(this, server)
              })
            }
          })
        }
      }
    )
  }

  return { ...plugin, configureServer }
}

// Foundation registers these disjoint projects in the shared Vitest config.
// Library/benchmark/PG/native projects retain their existing owners and gates.
export const websiteProjects = (provider: BrowserProviderOption) => [
  defineProject({
    plugins: [fixtureStyles()],
    resolve: { dedupe: ["react", "react-dom"] },
    test: {
      name: "website-unit",
      environment: "node",
      include: [`${testDirectory}/*.unit.ts`]
    }
  }),
  defineProject({
    resolve: { alias: { "@playwright/test": requireWorker.resolve("@playwright/test") } },
    test: {
      name: "website-e2e",
      environment: "node",
      include: [`${testDirectory}/*.e2e.ts`],
      fileParallelism: false,
      hookTimeout: 120_000,
      testTimeout: 90_000
    }
  }),
  defineProject({
    resolve: { dedupe: ["react", "react-dom"] },
    plugins: [fixtureStyles()],
    test: {
      name: "website-browser",
      include: [`${testDirectory}/*.browser.tsx`],
      browser: {
        enabled: true,
        headless: true,
        provider,
        instances: [{ browser: "chromium" }]
      }
    }
  })
]
