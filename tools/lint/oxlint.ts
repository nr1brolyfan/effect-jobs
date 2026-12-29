import type { UserConfig } from "vite"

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
              "**/Postgres.js",
              "**/Sqlite.js",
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
          ...["runPromise", "runPromiseExit", "runSync", "runSyncExit"].map((property) => ({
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
