import { playwright } from "@vitest/browser-playwright"
import type { UserConfig } from "vite"
import { defineConfig } from "vite-plus"
import { configDefaults } from "vitest/config"
import { websiteProjects } from "./apps/website/tests/modernization/Projects.js"
import oxlint from "./tools/lint/oxlint.json" with { type: "json" }

const paddedStatements = ["block-like", "multiline-const", "multiline-let", "multiline-expression"]

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "workspace",
          exclude: [
            ...configDefaults.exclude,
            ".toolchain/**",
            "apps/playground-worker/tests/native/**",
            "tests/poc/**",
            "tests/benchmarks/postgresql/Support.test.mjs"
          ]
        }
      },
      ...websiteProjects(playwright())
    ]
  },
  fmt: {
    semi: false,
    trailingComma: "none",
    printWidth: 110,
    sortPackageJson: false,
    sortImports: { newlinesBetween: false, sortSideEffects: false },
    ignorePatterns: [
      "**/*.md",
      "**/.alchemy/**",
      "**/.wrangler/**",
      "**/node_modules/**",
      "**/dist/**",
      "**/coverage/**",
      "**/.toolchain/**",
      "**/bun.lock"
    ],
    overrides: [
      {
        files: ["README.md", "apps/website/src/content/docs/concepts/api-design-decisions.mdx"],
        options: { embeddedLanguageFormatting: "off" }
      }
    ]
  },
  lint: {
    // Stock Vite+ types don't know about the patched Oxlint's effecttsgo plugin.
    extends: [oxlint as NonNullable<UserConfig["lint"]>],
    ignorePatterns: ["**/dist/**", ".agents/**"],
    jsPlugins: ["@gregdev/oxlint-plugin-padding-lines"],
    rules: {
      curly: ["error", "all"],
      "@gregdev/oxlint-plugin-padding-lines/padding-line-between-statements": [
        "error",
        { blankLine: "always", prev: "*", next: paddedStatements },
        { blankLine: "always", prev: paddedStatements, next: "*" },
        { blankLine: "always", prev: "*", next: "return" }
      ]
    }
  }
})
