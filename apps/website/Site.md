# Website build contract

Use the [pinned tools](../../docs/ci.md) from a prepared workspace. Run these
commands at the repository root:

```sh
bun run site:check
bun run check:docs:reference
bun run check:docs:snippets
bun run site:build
bun run site:test
bun run site:routes
bun run site:browser
bun run site:alignment
bun run site:islands
bun run site:landing
```

`site:check` syncs content and typechecks authored TypeScript. `site:build`
compiles the templates and writes `apps/website/dist/site`. `site:routes`
checks the preview asset adapter, including method and private-path denials.
For native Workers routing, see [hosting](hosting/README.md).

`src/pages/index.astro` owns `/`. Starlight renders `src/content/docs` under
`/docs`. The guide order is in `src/components/docs/Navigation.ts`. Generate
module navigation with `bun run generate:docs:reference`. Keep redirects in
`astro.config.ts` and `public/_redirects` consistent. The sitemap uses
`https://effect-jobs.dev`. Pagefind indexes the public content.

Shared colors live in `src/styles/site/tokens.css`. Landing authors import that
file directly; Starlight loads it through `docs.css`. Standard Markdown/MDX and
Starlight components need no custom imports.

Import `src/components/docs/CodeExample.astro` in MDX. Its required `sourcePath`
is a filename relative to `examples/docs`, e.g. `orders/Contracts.ts`; `region` is
optional. `role` supplies an accessible role label; order source panels display
the actual path relative to the example root. Matching `// #region NAME` and `// #endregion NAME` lines delimit a
region and are omitted from its rendered text. Missing, duplicate, reversed or
unclosed markers fail the build. Paths are confined to the real example directory,
including symlink resolution. Snippet extraction renders source without importing
or executing it. The example owner's qualification remains responsible for types,
public API compatibility and runtime behavior.

## Run the examples

- `bun run qualify:docs:examples` checks a worker, replay, key conflicts and ordered child results in memory.
- `bun run qualify:docs:driver` typechecks and runs the Bun SQLite rollback scenario.
- `bun run qualify:docs:orders` uses Docker and the loopback-only `postgres:16.15-alpine` fixture. It installs the application migration, checks rollback and replay, then verifies confirmation and invoice delivery with a synthetic mail service.

The Node qualification entry points launch Bun with environment-file loading disabled.
The examples use the public package and the pinned Drizzle preview. The application
owns its SQL migrations. No cloud account or mail provider is required.
