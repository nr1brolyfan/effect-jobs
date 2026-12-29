# Website test projects

Run `bun run test:website` from a prepared repository after `bun run playground:build` and browser installation.

- `website-unit` checks snippet extraction, asset boundaries, contrast and fixture resource cleanup.
- `website-browser` mounts React primitives in Chromium with the official StyleX transform.
- `website-e2e` launches the dashboard, date/time fixture and built-site checks. `SiteAdapters.e2e.ts` can run independently after `bun run site:build`.

The dashboard checks use the disposable preview in `tests/ui` and verify command reconciliation after a lost response. Site checks use the static adapter with an empty dashboard map. Each child has a deadline and records both output streams in `apps/website/dist/evidence/test-continuation`.

`node apps/website/tests/modernization/ProviderLifecycle.ts` opens Vitest hosts, checks that every selected module ran and requires natural exit after teardown. `--smoke` covers one file from each project.
