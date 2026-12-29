# Website and playground boundaries

Astro and Starlight build the public landing page and documentation. The React
playground has its own Vite build. Neither the dashboard nor an API is part of
the public documentation deployment.

| Responsibility | Source | Output or consumer |
| --- | --- | --- |
| Landing page and guides | `apps/website/src` | `apps/website/dist/site` |
| Assets-only Alchemy build | `apps/website/hosting` | `apps/website/dist/hosting/client` |
| Checked examples | `apps/website/examples/docs` | MDX `CodeExample` panels |
| React dashboard | `apps/playground/src` | `apps/playground/dist/Client.js`, `Jobs.css` |
| Local routing and sessions | `apps/playground-worker/hosting` | Loopback Bun preview |
| Dashboard schemas | `packages/playground-contracts/src/Dashboard.ts` | Client and server |

Only serve the indicated static directory. The parent `dist` also contains
build receipts, test evidence and temporary declaration output. The preview
handles `/demo`, `/jobs` and `/api/` separately. Its origin policy checks the
actual request origin, and private writes require a matching Origin header.
See [the playground guide](playground.md) and [site commands](../apps/website/Site.md).

## Build and verification

Use the [pinned tools](ci.md) and a prepared workspace. The website imports the
built library through the package export map. Keep its file dependency and the
application on the same Effect installation. `bun run site:check` covers the
examples, landing fixture and islands. `bun run site:build` compiles the Astro
templates, extracts StyleX, hashes inline scripts and indexes static pages with
Pagefind. `bun run playground:build` assembles the separate applications.

The [Vite+ config](../vite.config.ts) registers `workspace`, `website-unit`,
`website-browser` and `website-e2e`. Browser tests need Chromium. The site
adapters serve built bytes through the preview asset adapter; the separate
[hosting qualification](../apps/website/hosting/README.md) runs the native
Workers assets layer. Neither test deploys anything.

## API reference

`tests/docs-reference/Reference.ts` in the website workspace reads the package
export map, resolves root namespaces and inspects fresh TypeScript declarations
in a temporary directory. It emits the module pages, grouped export tables,
navigation and source inventory. Export descriptions come from JSDoc, with
short usage notes in `tests/docs-reference/Summaries.ts` for undocumented symbols.
Run `bun run generate:docs:reference` after
public source changes, review the generated files, then run
`bun run check:docs:reference`. Handwritten guides embed regions from the
examples tree. Use `bun run check:docs:snippets` to validate all paths and markers.

## Editorial and executable examples

Use the checked synthetic order confirmation/invoice narrative for the guided
path. Retain report examples as checked reference recipes. No real provider
credentials, email delivery or cloud resources are needed for examples. Introduce
a realistic problem before the solution: slow request, crash between application
write and submission, duplicated request, interrupted worker, ambiguous external
outcome. Then show the smallest useful code, visual or table and the result.
Avoid long prose and repeated paragraphs; use concise connective explanation.
Reference entries need not invent a story. Never omit essential correctness or
security constraints merely to shorten a page.

All executable-looking examples must correspond to actual current public APIs.
Use public imports, explicit service requirements, realistic resource ownership
and honest error channels. No copied library internals, fabricated API, production
claims, placeholder no-op presented as a working integration, or silent replay
of unknown outcomes. Mark partial snippets as partial and link their complete
checked example.

## Visual and accessibility contract

Dark neutral surfaces, high-contrast body text, muted secondary text and restrained
status accents. Color never carries state alone. Shared tokens for site/docs;
Starlight styling uses its supported CSS customization rather than forced StyleX.
Readable line lengths/code overflow, clear sidebar/TOC hierarchy and useful search.
Native navigation remains fast and keyboard/focus/browser-history behavior correct.
No page-transition system solely for visual smoothness.

Verify mobile, keyboard-only usage, focus visibility, zoom, contrast and
prefers-reduced-motion. Reduced-motion and no-JavaScript landing remain meaningful;
docs prose/code are statically readable. Motion is progressive enhancement, not
the sole explanation. Do not embed private dashboard data in screenshots.
