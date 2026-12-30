import { relative, resolve } from "node:path"
import { unplugin, type UserOptions } from "@stylexjs/unplugin"
import * as Arr from "effect/Array"
import * as Bool from "effect/Boolean"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Str from "effect/String"
import type { UnpluginInstance } from "unplugin"
import { defineConfig } from "vite"

const encodeModules = Schema.encodeResult(Schema.fromJsonString(Schema.Array(Schema.String), { space: 2 }))

const stylex: UnpluginInstance<Partial<UserOptions>, false> = unplugin

// Standard Vite compilation directly from TypeScript; no generated source mirror.
export default defineConfig((environment) => {
  const fixture = environment.mode === "fixtures"
  const name = Bool.match(fixture, { onTrue: () => "Fixture", onFalse: () => "Client" })

  return {
    plugins: [
      stylex.vite({
        dev: false,
        runtimeInjection: false,
        treeshakeCompensation: true,
        unstable_moduleResolution: { type: "commonJS", rootDir: import.meta.dirname }
      }),
      {
        name: "playground-browser-boundary",
        generateBundle() {
          const repository = resolve(import.meta.dirname, "../..")

          const modules = Arr.sort(
            Arr.map(
              Arr.filter(
                this.getModuleIds(),
                (path) =>
                  Str.startsWith(path, repository + "/apps/") ||
                  Str.startsWith(path, repository + "/packages/")
              ),
              (path) => relative(repository, path)
            ),
            Str.Order
          )

          Option.match(
            Arr.findFirst(
              modules,
              (path) =>
                Str.startsWith(path, "apps/playground-worker/") || (!fixture && Str.includes(path, "/tests/"))
            ),
            {
              onSome: (path) => this.error(`Forbidden browser dependency: ${path}`),
              onNone: () => undefined
            }
          )

          this.emitFile({
            type: "asset",
            fileName: `${name}.modules.json`,
            source: Result.match(encodeModules(modules), {
              onSuccess: (json) => json + "\n",
              onFailure: (error) => this.error(error.message)
            })
          })
        }
      }
    ],
    define: {
      "process.env.NODE_ENV": Bool.match(fixture, {
        onTrue: () => '"development"',
        onFalse: () => '"production"'
      })
    },
    build: {
      outDir: "dist",
      emptyOutDir: !fixture,
      minify: true,
      lib: {
        entry: resolve(import.meta.dirname, "src/Client.ts"),
        formats: ["es"],
        fileName: name,
        cssFileName: "Jobs"
      },
      cssCodeSplit: false,
      rolldownOptions: {
        output: {
          entryFileNames: `${name}.js`,
          codeSplitting: false
        }
      }
    }
  }
})
