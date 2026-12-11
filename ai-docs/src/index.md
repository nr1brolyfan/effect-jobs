# Effect implementation patterns

The jobs observability example is part of the maintained compiler gate. Other
files are reference patterns; auth fixtures and historical wiring are local
documentation, not package APIs. Load only what the task needs.

For library Layer design, start with [the concise design guide](./01_services/40_library-layer-design.ts); it defines principles, not new package exports.

```text
Always:          01_services, 02_modeling, 03_errors, 08_style
Operation:       + 04_observability, 05_resources, 09_testing
Persistence:     + 05_resources, 06_persistence, 09_testing
Transport:       + 02_modeling, 03_errors, 07_transport, 09_testing
External API:    + 10_boundaries
```

Production code is the final authority when a snippet and the pinned Effect API diverge.
