// Local HTTP asset FFI. Build output only, never source directories or environment.
import { createHash } from "node:crypto"
import { readFileSync, readdirSync } from "node:fs"
import { resolve, extname, relative } from "node:path"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as String from "effect/String"

type Asset = readonly [string | Uint8Array<ArrayBuffer>, string]
interface AssetsOptions {
  readonly siteDirectory: string
  readonly dashboard: Readonly<Record<string, Asset>>
}

const types: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".ico": "image/vnd.microsoft.icon",
  ".png": "image/png",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm"
}

const dashboardPolicy =
  "default-src 'self'; connect-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'none'"

// Hash the final HTML bytes, including Starlight's inline initialization scripts.
// The dashboard retains its separate existing policy. Site content is trusted build input.
const sitePolicy = (entry: Asset) => {
  const hashes = Boolean.match(String.startsWith(entry[1], "text/html"), {
    onTrue: () =>
      Array.map(
        Array.fromIterable(String.matchAll(entry[0].toString(), /<script\b[^>]*>([\s\S]*?)<\/script>/gi)),
        ([, body = ""]) => "'sha256-" + createHash("sha256").update(body).digest("base64") + "'"
      ),
    onFalse: () => []
  })

  return (
    "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; script-src 'self' 'wasm-unsafe-eval' " +
    // Repeating the same hash (for example, for external script tags with
    // empty bodies) does not change CSP or require a distinct header rule.
    Array.join(Array.dedupe(hashes), " ") +
    "; style-src 'self' 'unsafe-inline'"
  )
}

export const loadSite = (directory: string) => {
  type Entry = readonly [string, Asset]

  const walk = (current: string): Array<Entry> =>
    Array.flatMap(readdirSync(current, { withFileTypes: true }), (entry) => {
      const file = resolve(current, entry.name)

      return Match.value(entry).pipe(
        Match.when(
          (item) => item.isDirectory(),
          () => walk(file)
        ),
        Match.when(
          (item) => item.isFile(),
          (): Array<Entry> => {
            const path = "/" + String.replaceAll(relative(directory, file), "\\", "/")
            const value: Asset = [readFileSync(file), types[extname(file)] ?? "application/octet-stream"]

            const aliases = Match.value(path).pipe(
              Match.when(String.endsWith("/index.html"), () => [String.slice(path, 0, -11) || "/"]),
              Match.when(
                (name) => String.endsWith(name, ".html") && name !== "/404.html",
                () => [String.slice(path, 0, -5)]
              ),
              Match.orElse(() => [])
            )

            return Array.map([path, ...aliases], (name): Entry => [name, value])
          }
        ),
        Match.orElse(() => [])
      )
    })

  return new Map(walk(resolve(directory)))
}

export const createAssets = (options: AssetsOptions) => {
  const site = loadSite(resolve(options.siteDirectory))

  return (request: Request) =>
    Boolean.match(request.method === "GET" || request.method === "HEAD", {
      onFalse: () => new Response(null, { status: 405 }),
      onTrue: () => {
        const path = String.replace(new URL(request.url).pathname, /\/$/, "") || "/"
        // Dashboard and API routes can never fall through to a site asset.

        const reservedPath = Array.some(
          ["/jobs", "/api", "/demo"],
          (prefix) => path === prefix || path === prefix + ".html" || String.startsWith(path, prefix + "/")
        )

        const dashboard = options.dashboard[path]

        const asset = Option.fromNullishOr(dashboard).pipe(
          Option.orElse(() => Option.fromUndefinedOr(site.get(path)).pipe(Option.filter(() => !reservedPath)))
        )

        return Option.match(asset, {
          onNone: () => new Response("Not found", { status: 404 }),
          onSome: (entry) =>
            new Response(
              Boolean.match(request.method === "HEAD", { onTrue: () => null, onFalse: () => entry[0] }),
              {
                headers: {
                  "Content-Type": entry[1],
                  "Cache-Control": "no-store",
                  "Content-Security-Policy": Boolean.match(!!dashboard, {
                    onTrue: () => dashboardPolicy,
                    onFalse: () => sitePolicy(entry)
                  }),
                  "X-Content-Type-Options": "nosniff"
                }
              }
            )
        })
      }
    })
}
