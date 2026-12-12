# effect-jobs repository instructions

Work only within the authorized effect-jobs scope. Preserve owner changes,
private environment files and unrelated worktrees. Use an isolated branch.

- Read `specs/architecture-decisions.md` and the relevant contracts in `specs/`.
  See `docs/ai/` for Effect implementation guidance and `.agents/traits/` for
  project conventions. Keep implementation history out of usage guides.
- Keep core imports portable. Preserve registered migration bytes and recovery
  across versions. Use disposable local resources for integration tests.
- Use the pinned tools in `docs/ci.md`. Run affected checks locally before
  pushing, including `bun run verify` and the relevant runtime gates for
  toolchain, storage or public API changes. Report failed or skipped checks.
- Use Conventional Commits. Review the final diff and preserve a verifiable
  commit for review. Publishing, merging and deployment require owner approval.
