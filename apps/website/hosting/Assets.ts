import { createHash } from "node:crypto"
import { readFile, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { AstroIntegration } from "astro"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as String from "effect/String"

class SharedStylesheetError extends Data.TaggedError("SharedStylesheetError") {
  override readonly message = "Expected one shared StyleX extraction stylesheet"
}

class CspHeaderLimitError extends Data.TaggedError("CspHeaderLimitError") {
  override readonly message = "Static CSP exceeds header limit"
}

// Build tooling: hash the final HTML, including Starlight/Expressive Code scripts.
// The assets-only Worker enforces this policy through Cloudflare's _headers file.
export const productionAssets = (): AstroIntegration => ({
  name: "effect-jobs-production-assets",
  hooks: {
    "astro:build:done": (options) =>
      // oxlint-disable-next-line effect-jobs/no-run-effect -- Astro awaits its build hook as a Promise.
      Effect.runPromise(
        Effect.gen(function* () {
          const directory = fileURLToPath(options.dir)
          const files = yield* Effect.promise(() => readdir(directory, { recursive: true }))
          // ShellStyles are extracted alongside illustration styles, even for pages without illustrations.
          const sharedStyles = Array.filter(files, (file) => /^_astro\/Playback\.[^/]+\.css$/.test(file))

          yield* Effect.fail(new SharedStylesheetError()).pipe(
            Effect.when(Effect.succeed(sharedStyles.length !== 1))
          )

          const sharedHref = `/${sharedStyles[0]}`

          const hashes = yield* Effect.forEach(
            Array.filter(files, String.endsWith(".html")),
            Effect.fnUntraced(function* (file: string) {
              const path = join(directory, file)
              const original = yield* Effect.promise(() => readFile(path, "utf8"))

              const html = yield* Boolean.match(String.includes(original, `href="${sharedHref}"`), {
                onTrue: () => Effect.succeed(original),
                onFalse: () => {
                  const linked = String.replace(
                    original,
                    "</head>",
                    `<link rel="stylesheet" href="${sharedHref}"></head>`
                  )

                  return Effect.promise(() => writeFile(path, linked)).pipe(Effect.as(linked))
                }
              })

              const inline = Array.filter(
                String.matchAll(html, /<script\b([^>]*)>([\s\S]*?)<\/script>/gi),
                ([, attributes = "", body]) => !!body && !/\bsrc\s*=/.test(attributes)
              )

              return Array.map(
                inline,
                ([, , script = ""]) => `'sha256-${createHash("sha256").update(script).digest("base64")}'`
              )
            })
          )

          const policy = Array.join(
            [
              "default-src 'self'",
              `script-src 'self' 'wasm-unsafe-eval' ${Array.join(Array.sort(Array.dedupe(Array.flatten(hashes)), String.Order), " ")}`,
              "style-src 'self' 'unsafe-inline'",
              "img-src 'self' data:",
              "font-src 'self'",
              "connect-src 'self'",
              "object-src 'none'",
              "base-uri 'none'",
              "frame-ancestors 'none'",
              "form-action 'none'"
            ],
            "; "
          )

          // Cloudflare limits a header rule line to 2,000 characters. Fail the build
          // if future inline scripts exceed it rather than silently relaxing CSP.
          yield* Effect.fail(new CspHeaderLimitError()).pipe(
            Effect.when(Effect.succeed(policy.length + 27 > 2000))
          )

          yield* Effect.promise(() =>
            writeFile(
              join(directory, "_headers"),
              `/*\n  Content-Security-Policy: ${policy}\n` +
                "  X-Content-Type-Options: nosniff\n" +
                "  Referrer-Policy: strict-origin-when-cross-origin\n" +
                "  X-Frame-Options: DENY\n" +
                "  Permissions-Policy: camera=(), microphone=(), geolocation=()\n" +
                "  Strict-Transport-Security: max-age=31536000\n" +
                "  Cache-Control: public, max-age=0, must-revalidate\n" +
                "/_astro/*\n  ! Cache-Control\n  Cache-Control: public, max-age=31536000, immutable\n"
            )
          )
        })
      )
  }
})
