# Dashboard UX integration qualification

This local follow-up starts at `0099ffef68397f78ea670c526df1528636497e54` and
integrates the exact original reads, primitives and DateTime slices. It preserves
the existing dark StyleX identity and six-state palette. No source preview,
port 8787, backend contract, migration, library API or cloud resource is changed.

Dashboard statistics, chart and tab counts now use authoritative `state.stats`.
The displayed snapshot remains mounted while a different query loads, with
localized `aria-busy` and a visible live announcement identifying previous results.
Failed replacement retains that announcement and manual reconciliation. Revoked
identity/generation never retains old rows, counts or detail. Read recovery is a
ghost action next to live status; creation and the scenario/reset lab remain
available in the private playground and are absent from read-only demo.

Shared Base UI tabs use manual keyboard activation. The current panel is kept
mounted when its controlled value changes. Numbered pagination and 20/50 limits
use actual known cursor history, including the next neighbor. These are browsing
positions, not filtered ranks, total page counts or arbitrary jumps. See
CursorPagination.md for concurrent-change and scope-reset semantics. A localized
page count reports the displayed query only after successful replacement.

Every displayed timestamp uses DateTime: Updated and Terminal columns, detail
Updated/Terminal/observation/availability/retry, and session expiration. Null
terminal time remains Not recorded. Local date/year/time with seconds is visible;
keyboard/touch details expose timezone/offset, exact local and UTC time, and ISO.
The persisted availableAt and countdown/eligibility calculation are unchanged.

Body/table roles use 14px, secondary 13px and small metadata 12px, with existing
sans/mono families. The table scrolls horizontally inside its panel on narrow
screens; tabs and page controls wrap. Prose remains within 72ch. No additional
font, Temporal, Tailwind, Next pipeline or second theme was introduced.

## Reproduction

```sh
bun install --frozen-lockfile --ignore-scripts
bun run workspace:prepare
bun run test:browser:install
bun run playground:check
bun run playground:build
bun run test:website
bun run playground:test:primitives
bun apps/website/tests/ui/DateTime.browser.ts
node apps/website/tests/ui/Ux.ts
bun apps/website/tests/ui/StatsChart.render.tsx
node apps/website/tests/ui/Production.ts
bun run check:postgresql
bun run test:release-imports
bun run check:docs:api
```

For local PostgreSQL and workerd, use Docker and the pinned Chromium. Build
once and keep separate evidence directories for the two browser runs:

```sh
export PLAYGROUND_EVIDENCE_DIRECTORY="$(mktemp -d "$PWD/.toolchain/ux-runtime-XXXXXX")"
node apps/playground-worker/tests/integration/Build.ts
python3 apps/playground-worker/tests/integration/BrowserRunOwned.py react
PLAYGROUND_EVIDENCE_DIRECTORY="$PLAYGROUND_EVIDENCE_DIRECTORY/refresh" \
  python3 apps/playground-worker/tests/integration/BrowserRunOwned.py refresh
```

`React.ts` verifies delayed navigation, retry, focus, eviction, reconnect, rotation, private
reset and expiry. The generator deadline is independent of reset admission.
The test holds a real RetryScheduled row until its persisted deadline and
requires worker completion without rewriting job lifecycle timestamps.
`RefreshRuntime.ts` checks stable background reads, cursor recovery, authorization
changes and keyboard navigation against a separate disposable database.

## Browser and design evidence

Ux.ts serves the actual production bundle under self-only CSP with synthetic
65-job HTTP responses. A local `ws` fixture provides admission-ready signals; this
avoids unrelated missing-socket reconnect noise during deliberate HTTP delays.
Real WS behavior is qualified only by the separately labeled workerd receipt. Delayed server responses demonstrate retained rows,
mounted shell/table/chart, stable global statistics and filter keyboard focus and
scroll. It checks neighboring numbered/back navigation, page-size scope reset,
counts, failed replacement/recovery, expiry and generation change racing old HTTP.
Generation invalidation must clear rows/stats/details before replacement and must
fence the late old response. It opens exact dates through Enter/Space and checks
Escape/Close focus restoration. Desktop/mobile axe has zero WCAG2/2.1 A/AA
violations. A separate Chromium touch context taps a real DateTime popup,
asserts at least 44px trigger/Close targets and 390px popup containment.
These are automated Chromium observations, not physical-device claims.

Before screenshots came from an archived exact base built with local pinned
dependencies, served the same synthetic dataset and date in Europe/Warsaw.
No source-preview cache or private data was used. `Ux.ts --before` requires
recreating that base archive under `.toolchain/ux-base`, with local dependency
resolution, and building its website first. The archive is disposable; preserve
its receipt/artifact hashes and screenshots before removal. Keep generated
archives excluded from any test or formatting discovery.

## Pagination focus

The dashboard remembers the focused
pagination control and restores it with preventScroll after loading only when it
still exists, is enabled and the browser focus remains on body. Moving focus,
pressing Tab or pointing outside the pagination cancels restoration.

## Limits

Local PG/workerd/Chromium results apply to the exact bundle tested. See the
[CI guide](../../../../docs/ci.md) for the separate PostgreSQL runtime matrix.
Hosted Cloudflare, physical touch devices and other browser engines are outside
the scope of these checks.
