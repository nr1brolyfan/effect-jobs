// The standalone evidence commands and Vitest register the same checks.
export const test: (name: string, check: () => void | Promise<void>) => void | Promise<void> = process.env[
  "VITEST"
]
  ? (await import("vitest")).test
  : (await import("node:test")).test
