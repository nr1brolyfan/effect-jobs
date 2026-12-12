# Website and playground boundaries

The public site and browser playground build independently. Their HTTP paths,
cookie policy, CSRF checks and content security policies remain owned by the
worker and its asset adapter. Moving a source file does not change a public URL.

| Responsibility                               | Source                                                    | Build output                                         |
| -------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------- |
| Public landing and documentation             | `apps/website/src/{pages,components,content,styles/site}` | `apps/website/dist/site`                             |
| React playground                             | `apps/playground/src`                                     | `apps/playground/dist/Client.js`, `Jobs.css`         |
| HTTP admission, reads, commands and upgrades | `apps/playground-worker/src/server`                       | Worker bundle                                        |
| Origin policy                                | `apps/playground-worker/src/OriginPolicy.ts`              | Worker bundle                                        |
| Portable HTTP route map                      | `packages/playground-contracts/src/Routes.ts`             | `@effect-jobs/playground-contracts/Routes`           |
| Portable WebSocket schemas and bounds        | `packages/playground-contracts/src/LiveProtocol.ts`       | `@effect-jobs/playground-contracts/LiveProtocol`     |
| Scenario payload schemas                     | `packages/playground-contracts/src/ScenarioPayloads.ts`   | `@effect-jobs/playground-contracts/ScenarioPayloads` |
| Scenario catalog identities                  | `packages/playground-contracts/src/ScenarioCatalogs.ts`   | `@effect-jobs/playground-contracts/ScenarioCatalogs` |
| UI fixture entry, client and HTML            | `apps/playground/tests/fixtures`                          | Explicit fixture build only                          |

For local setup and private API access see [the playground guide](playground.md).

## Commands and compiler contract

From the repository root, install locked dependencies and prepare the library
and private contracts:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run workspace:prepare
```

```sh
bun run --cwd apps/playground build
bun run site:build
bun run playground:build
bun run playground:fixtures
bun run playground:check
bun run playground:lint
bun run site:check
bun run site:test
bun run site:routes
node apps/website/tests/ui/Production.ts
```

The first two build commands are independent; `playground:build` assembles
contracts, browser, worker and site for local integration. Fixture compilation
uses the same Vite configuration with explicit modes and produces independent
`FixtureEntry.js` and `BrowserEntry.js` bundles. `UI_BUILD_DIRECTORY` selects an
isolated output directory for existing browser fixtures.

`apps/playground/vite.config.ts` compiles original TypeScript through Vite and
the official StyleX unplugin. It extracts static CSS with runtime injection
disabled, resolving the existing `.js` theme imports directly to TypeScript.
There is no production Babel source mirror or Bun compiler. `build.ts` is a
fixture orchestration entrypoint using Vite's build API. The build rejects worker
imports and production test imports and emits a module inventory for each entry.

## Canonical installation and website test projects

Bun 1.4.2 uses the hoisted linker in `bunfig.toml`. Keep one root library
link: duplicate nested `effect-jobs@root:` lock entries produce incorrect
workspace-relative links in this Bun release. A clean locked install must
resolve every consumer to the root library, without manual node_modules aliases.
The contracts qualification runner resolves ESM exports and checks their bytes;
its independent packed consumer also installs with Bun.

The shared Vitest registrar consumes `websiteProjects(playwright())` from the
test slice: website-unit, website-e2e and website-browser. Existing workspace
suites, exclusions, standalone Field/Theme guards, soak and PostgreSQL gates
remain registered. The browser binaries must be installed before `verify`:

```sh
bun run test:browser:install
bun run test:website
bun run site:models
bun run site:browser
```

## Editorial and executable examples

Use the checked synthetic order confirmation/invoice narrative for the guided
path. Retain report examples as checked reference recipes. No real provider
credentials, email delivery or cloud resources are needed for examples. Introduce
a realistic problem before the solution: slow request, crash between application
write and enqueue, duplicated request, interrupted worker, ambiguous external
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
