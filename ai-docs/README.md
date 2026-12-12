# effect-jobs AI docs

Load `src/index.md`, then only the topic files relevant to the task. The TypeScript files are the documentation: preferred patterns and the few important anti-patterns are expressed as code with short comments.

The maintained jobs observability example is checked by `bun run check:docs:observability`
and the root `verify` gate. The registration examples use documentation-only
fixtures. The password/session HTTP wiring is a historical reference; its
implementations live outside this repository. `ai-docs/tsconfig.json` is a
separate diagnostic for the reference material.
