import { playwright } from "@vitest/browser-playwright"
import type { UserConfig } from "vite"
import { defineConfig } from "vite-plus"
import { configDefaults } from "vitest/config"
import { websiteProjects } from "./apps/website/tests/modernization/Projects.ts"
import oxlint from "./tools/lint/oxlint.ts"

const paddedStatements = ["block-like", "multiline-const", "multiline-let", "multiline-expression"]

const config = defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "workspace",
          exclude: [
            ...configDefaults.exclude,
            ".toolchain/**",
            ".worktrees/**",
            "apps/playground-worker/tests/native/**"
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
  }
})

export default {
  ...config,
  lint: {
    ...oxlint,
    ignorePatterns: ["**/dist/**", ".agents/**"],
    jsPlugins: ["@gregdev/oxlint-plugin-padding-lines", "./tools/lint/Functional.ts"],
    rules: {
      ...oxlint.rules,
      "typescript/consistent-type-assertions": ["error", { assertionStyle: "never" }],
      "typescript/restrict-template-expressions": [
        "error",
        { allowAny: false, allowNullish: false, allowRegExp: false, allowNumber: true, allowBoolean: true }
      ],
      "typescript/no-unnecessary-condition": [
        "error",
        { allowConstantLoopConditions: "only-allowed-literals" }
      ],
      curly: ["error", "all"],
      "@gregdev/oxlint-plugin-padding-lines/padding-line-between-statements": [
        "error",
        { blankLine: "always", prev: "*", next: paddedStatements },
        { blankLine: "always", prev: paddedStatements, next: "*" },
        { blankLine: "always", prev: "*", next: "return" }
      ]
    } satisfies NonNullable<UserConfig["lint"]>["rules"]
  }
}
