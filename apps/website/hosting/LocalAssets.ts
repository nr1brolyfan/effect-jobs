import { Miniflare } from "miniflare"

// Miniflare v5 requires a manifest even for assets-only configurations.
// Misses must reach the native 404 layer, never a user Worker.
export const start = (directory: string) =>
  new Miniflare({
    workers: [
      {
        config: {
          name: "docs",
          compatibilityDate: "2026-10-13",
          manifest: {
            mainModule: "trap.js",
            modules: {
              "trap.js": {
                type: "esm",
                contents: 'export default {fetch(){throw Error("Unexpected user Worker execution")}}'
              }
            }
          },
          assets: {
            directory,
            hasUserWorker: false,
            htmlHandling: "drop-trailing-slash",
            notFoundHandling: "404-page"
          }
        }
      }
    ]
  })
