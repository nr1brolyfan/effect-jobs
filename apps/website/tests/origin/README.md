# Explicit preview origin policy

`apps/playground-worker/src/OriginPolicy.ts` is a pure finite admission policy. Its frozen
API is `make({ configuredOrigin: string, localPreview: boolean })`, returning
`resolve(requestOrigin): string | undefined` and
`matches(requestOrigin, suppliedOrigin: string | null): boolean`.
Invalid configuration produces a deny-all policy without throwing. Configuration
must be a canonical origin, without credentials, whitespace, path, query,
fragment or wildcard. Preview requires HTTP `localhost` or `127.0.0.1` with a
nonempty valid port (1–65535); an explicit default port is not a canonical origin
and fails closed. Hosted mode requires the exact configured HTTPS origin.

Preview permits exactly the two hostnames at that configured port. Resolution
returns the actual origin supplied by the request URL. `matches` additionally
requires the supplied Origin header to equal that actual origin. It never
accepts a cross-alias POST, foreign port, suffix host, IPv6 alias,
Host override or forwarded-header override. No credential/cookie sharing between
aliases is introduced.

## Qualification

Run `vp test run --project workspace apps/website/tests/origin` from a prepared workspace. `Policy.test.ts` exercises canonical and malformed origins. `Admission.test.ts` starts a scoped Bun preview handler with in-memory SQLite, verifies that only a same-origin request receives session cookies, and denies unauthenticated reads and requests to another port.
