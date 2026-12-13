# Playground UI ownership and state

Dashboard only coordinates navigation, selection focus and layout. JobsList and
JobsTable subscribe to query/list/status and selection; JobsOverview reads summary
atoms. SessionStatus reads transport/session data. ScenarioLauncher and
JobDetailView own their independent clock subscriptions. No Dashboard stateAtom or
per-second clock subscription remains, and receipt notices cannot render the list.
The distribution ring uses native SVG with a seven-state text equivalent.
The table renders the current server page. State, catalog, resolution, queue,
last failure, update dates and ID search change the server query. The three
top failure counts come from the same filtered response before pagination.
The attention shortcut starts a global problem query. Open ID bypasses list
filters for a scoped detail lookup. View jobs starts a fresh exact-order query
from either detail view. Only applied filters enter list URLs; the date range
uses local calendar days with an exclusive next-midnight API boundary.

`DashboardLayout` accepts session and action slots. An application can supply its
own workspace identity and omit `ScenarioLauncher`. `CommandStatus` keeps the
original request and its receipt lookup accessible in the active detail or
above the list, independently of the launcher. Bind `JobsClient` to its
authenticated server: the playground catalog, synthetic providers, demo crypto,
and sandbox capacities belong to the example. Expose authorized operations from
the server and recheck all guards in the transaction that records the command.

FormAtoms adapts Effect 4 Atom registries to React's external-store boundary.
Every field acquires a private registry when subscribed. Layout cleanup immediately
revokes writes and resets its nodes; unsubscribe disposes the registry. StrictMode
resubscription acquires a fresh registry. No form atom uses keepAlive, a global
registry, a family, persistence, a URL or history. Initial values are nonsecret
empty/default values; forms must be keyed or revoked when identity changes.

SyntheticDocumentSession, payload plaintext and correction editors share the
selected detail lifetime, never the runtime registry. Existing abort/revision and
session-revision checks fence decrypt/seal completions. Relock, pagehide, popstate,
payload identity, mode/generation changes and unmount clear sensitive state. Local
key inputs remain uncontrolled and are cleared after reading. JavaScript strings
are dereferenced; this does not promise zeroization of browser/provider copies.
Commands receive only authenticated encoded replacements, retaining exact pending
request/receipt identity and unknown-outcome behavior.

`PayloadEditor` keeps one draft: editable fields or JSON. Both pass through
`PayloadDiff.parseReplacement` before submission. The UI shows changed paths,
rejects an unchanged document and protects the original identity. If the source
is missing, supply the whole document and require retained identity evidence.
`EvidencePage` follows a server cursor for history or related jobs, one page at
a time. Its lifetime follows job identity, lifecycle and problem version.

On generation change within the same sandbox the session can check the latest
unresolved non-reset receipt by operation and original request reference. It
discards the command and payload. The historical answer only updates the notice;
it cannot replace current rows or resend a command. Revocation, switching to a
different sandbox or closing the session clears the reference.

Run the focused semantic browser qualification from the repository root:

```sh
node apps/playground/tests/ui/FormAtoms.browser.ts
```

It builds with the canonical Vite/StyleX configuration and synthetic local data.
It checks field isolation, StrictMode, actual authenticated unlock/relock,
generation/pagehide/popstate revocation, stale completion fencing and zero list
commits for clock/receipt-only updates. It does not qualify native Alchemy or PG.
