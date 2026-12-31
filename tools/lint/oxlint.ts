import * as Array from "effect/Array"
import type { UserConfig } from "vite-plus"

// effect-tsgo patches Oxlint at runtime. Stock Vite+ only lists the built-in plugins.
type Lint = NonNullable<UserConfig["lint"]>
type Plugin = NonNullable<Lint["plugins"]>[number] | "effecttsgo"

const runners = [
  "node:test",
  "node:test/reporters",
  "bun:test",
  "@jest/globals",
  "jest",
  "mocha",
  "ava",
  "tap"
]

export default {
  options: {
    typeAware: true,
    typeCheck: false,
    reportUnusedDisableDirectives: "error"
  },
  plugins: ["typescript", "unicorn", "oxc", "effecttsgo"],
  overrides: [
    {
      files: [
        "src/**",
        "tests/**",
        "scripts/**",
        "examples/**",
        "docs/ai/**",
        "apps/**",
        "packages/playground-contracts/**",
        "tools/lint/**",
        "vite.config.ts",
        ".toolchain/probe-*/**"
      ],
      rules: {
        "effecttsgo/async-function": "error",
        "effecttsgo/try-catch-in-effect-gen": "error",
        "effecttsgo/new-promise": "error",
        "effecttsgo/promise-all-in-effect": "error",
        "effecttsgo/promise-race-in-effect": "error",
        "effecttsgo/global-date": "error",
        "effecttsgo/global-date-in-effect": "error",
        "effecttsgo/global-timers": "error",
        "effecttsgo/global-timers-in-effect": "error",
        "effecttsgo/global-random": "error",
        "effecttsgo/global-random-in-effect": "error",
        "effecttsgo/crypto-random-uuid": "error",
        "effecttsgo/crypto-random-uuid-in-effect": "error",
        "effecttsgo/global-json": "error",
        "effecttsgo/global-json-in-effect": "error",
        "effecttsgo/global-console": "error",
        "effecttsgo/global-console-in-effect": "error",
        "effecttsgo/global-fetch": "error",
        "effecttsgo/global-fetch-in-effect": "error",
        "effecttsgo/process-env": "error",
        "effecttsgo/process-env-in-effect": "error",
        "effecttsgo/schema-sync": "error",
        "effecttsgo/schema-sync-in-effect": "error",
        "effecttsgo/prefer-effect-array": "error",
        "effecttsgo/prefer-effect-record": "error",
        "effecttsgo/prefer-effect-string": "error",
        "effecttsgo/prefer-effect-number": "error",
        "effecttsgo/for-loop-push-to-for-each": "error",
        "effecttsgo/all-of-map-to-for-each": "error",
        "effecttsgo/flat-map-conditional-to-filter-or-fail": "error",
        "effecttsgo/match-to-result-or-option": "error",
        "effecttsgo/option-match-to-from-option": "error",
        "effecttsgo/result-match-to-from-result": "error",
        "effecttsgo/option-match-boolean-to-predicate": "error",
        "effecttsgo/option-match-to-combinator": "error",
        "effecttsgo/reexport-namespace-import": "error",
        "effecttsgo/no-static-layer-on-service": "error",
        "no-ternary": "error",
        "unicorn/no-abusive-eslint-disable": "error",
        "no-var": "error",
        "no-restricted-globals": ["error", { globals: ["Promise"], checkGlobalObject: true }],
        "typescript/no-restricted-types": [
          "error",
          { types: { Promise: "Use Effect.", PromiseLike: "Use Effect." } }
        ],
        "effect-jobs/no-if": "error",
        "effect-jobs/no-raw-sql": "error",
        "effect-jobs/no-inline-object-implementation": "error",
        "effect-jobs/no-manual-tag-comparison": "error",
        "effect-jobs/no-manual-tag-construction": "error",
        "effect-jobs/no-manual-tagged-union": "warn",
        "effect-jobs/no-catch-tag": "error",
        "effect-jobs/no-switch": "error",
        "effect-jobs/no-let": "error",
        "effect-jobs/no-loop": "error",
        "effect-jobs/no-throw": "error",
        "effect-jobs/no-try": "error",
        "effect-jobs/no-await": "error",
        "effect-jobs/no-node-assert": "error",
        "effect-jobs/no-mutation": "error",
        "effect-jobs/no-mutating-method": "error",
        "effect-jobs/prefer-collection": "error",
        "effect-jobs/no-global-alias": "error",
        "effect-jobs/no-unsafe-get": "error",
        "effect-jobs/no-run-effect": "error",
        "effect-jobs/no-global-time": "error",
        "effect-jobs/require-disable-reason": "error"
      }
    },
    {
      files: ["src/core/**", "packages/playground-contracts/src/**", ".toolchain/probe-*/**"],
      rules: { "effect-jobs/no-domain-null": "error" }
    },
    {
      files: ["src/**"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [...runners, "vitest", "@effect/vitest", "effect/testing"],
            patterns: ["vitest/*", "@vitest/*", "**/tests/**"]
          }
        ]
      }
    },
    {
      files: ["src/core/**", "src/internal/**", "src/storage/**", "src/JobPayload*.ts", "src/index.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              ...runners,
              "vitest",
              "@effect/vitest",
              "effect/testing",
              "drizzle-orm",
              "alchemy",
              "bun"
            ],
            patterns: [
              "node:*",
              "bun:*",
              "cloudflare:*",
              "drizzle-orm/*",
              "alchemy/*",
              "effect/sql/*",
              "**/drizzle/**",
              "**/Postgres.ts",
              "**/Sqlite.ts",
              "**/tests/**",
              "vitest/*",
              "@vitest/*"
            ]
          }
        ]
      }
    },
    {
      files: [
        "**/*.{test,spec,unit,integration,runtime,e2e,browser}.{ts,tsx,mts,js}",
        "tests/runtime/Storage.ts"
      ],
      rules: {
        "no-restricted-properties": [
          "error",
          { property: "only", message: "Focused tests skip coverage." },
          ...Array.map(["runPromise", "runPromiseExit", "runSync", "runSyncExit"], (property) => ({
            object: "Effect",
            property,
            message: "Use it.effect or it.live from @effect/vitest."
          }))
        ]
      }
    }
  ],
  rules: {
    "no-restricted-imports": ["error", ...runners],
    "no-dupe-keys": "error",
    "effecttsgo/any-unknown-in-error-context": "warn",
    "effecttsgo/class-self-mismatch": "warn",
    "effecttsgo/duplicate-package": "warn",
    "effecttsgo/effect-fn-implicit-any": "warn",
    "effecttsgo/experimental-api-usage": "warn",
    "effecttsgo/floating-effect": "error",
    "effecttsgo/floating-effect-in-vitest": "error",
    "effecttsgo/generic-effect-services": "warn",
    "effecttsgo/missing-effect-context": "error",
    "effecttsgo/missing-effect-error": "error",
    "effecttsgo/missing-layer-context": "error",
    "effecttsgo/missing-return-yield-star": "warn",
    "effecttsgo/missing-star-in-yield-effect-gen": "error",
    "effecttsgo/non-object-effect-service-type": "warn",
    "effecttsgo/obsolete-match-import": "warn",
    "effecttsgo/obsolete-schema-import": "warn",
    "effecttsgo/outdated-api": "warn",
    "effecttsgo/overridden-schema-constructor": "warn",
    "effecttsgo/promise-in-effect-success": "error",
    "effecttsgo/schema-literal-non-finite": "warn",
    "effecttsgo/schema-opaque-instance-member": "warn",
    "effecttsgo/unsafe-effect-type-assertion": "error",
    "effecttsgo/unnecessary-pipe": "error",
    "effecttsgo/unstable-api-usage": "warn",
    "effecttsgo/lazy-promise-in-effect-sync": "error",
    "effecttsgo/prefer-namespace-import": "error",
    "effecttsgo/run-effect-inside-effect": "error",
    "effecttsgo/schema-class-missing-brand": "off",
    "typescript/await-thenable": "error",
    "typescript/ban-ts-comment": "error",
    "typescript/no-base-to-string": "error",
    "typescript/no-floating-promises": "error",
    "typescript/no-misused-promises": "error",
    "typescript/no-non-null-assertion": "error",
    "typescript/no-unsafe-argument": "error",
    "typescript/no-unsafe-assignment": "error",
    "typescript/no-unsafe-call": "error",
    "typescript/no-unsafe-member-access": "error",
    "typescript/no-unsafe-return": "error",
    "typescript/switch-exhaustiveness-check": "error",
    "typescript/unbound-method": "error",
    "typescript/no-explicit-any": "error"
  }
} satisfies Omit<Lint, "plugins"> & { plugins: Plugin[] }
