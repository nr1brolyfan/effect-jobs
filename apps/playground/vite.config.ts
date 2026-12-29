import { relative, resolve } from "node:path"
import { unplugin, type UserOptions } from "@stylexjs/unplugin"
import type { UnpluginInstance } from "unplugin"
import { defineConfig } from "vite"

const stylex: UnpluginInstance<Partial<UserOptions>, false> = unplugin

// Standard Vite compilation directly from TypeScript; no generated source mirror.
export default defineConfig((environment) => {
  const fixture = environment.mode === "fixtures"
  const name = fixture ? "Fixture" : "Client"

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

          const modules = Array.from(this.getModuleIds())
            .filter(
              (path) => path.startsWith(repository + "/apps/") || path.startsWith(repository + "/packages/")
            )
            .map((path) => relative(repository, path))
            .sort()

          for (const path of modules) {
            if (path.startsWith("apps/playground-worker/") || (!fixture && path.includes("/tests/"))) {
              this.error(`Forbidden browser dependency: ${path}`)
            }
          }

          this.emitFile({
            type: "asset",
            fileName: `${name}.modules.json`,
            source: JSON.stringify(modules, null, 2) + "\n"
          })
        }
      }
    ],
    define: {
      "process.env.NODE_ENV": JSON.stringify(fixture ? "development" : "production")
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
