# Lifecycle properties

`Lifecycle.test.ts` allows one claim per drain. It simulates a lost worker by
interrupting the handler and advances the test clock to the lease boundary.
Each scenario checks the worker's retry and recovery counters, cancellation,
rolled-back writes, duplicate submissions, terminal result and event history.

From the repository root, run the control and receipt properties (seeds 715
and 716) and 40 worker scenarios (seed 717):

```sh
bun run test --project workspace tests/execution/Transitions.test.ts tests/execution/Lifecycle.test.ts
```

For 10,000 worker scenarios on isolated memory stores and Effect test clocks:

```sh
EFFECT_JOBS_LIFECYCLE_EXTENDED=1 bun run test --project workspace tests/execution/Lifecycle.test.ts
```

Repeat the same command to reproduce the generated cases. Keep the run count
fixed because it affects the generated sequence lengths. On failure, Vitest
reports the reduced scenario and a replay token. To isolate that case locally,
set `replay` to the token in the selected `arbitrary` options and rerun.
