/**
 * @title Consume implementation modules as namespaces
 *
 * Prefer namespace imports when a module is primarily consumed through generic
 * constructors such as make, layer, or layerNoDeps. The namespace is an ESM
 * module namespace, not a service dependency or a static-method API.
 * For this library, keep Layers as top-level exports in implementation modules
 * (e.g. `PostgreSqlJobs.layerNoDeps(options)` from `effect-jobs/PostgreSqlJobs`).
 * Static properties on a service class are convenient in backend-only apps,
 * but even unused defaults/mocks may be bundled with that class. Avoid them
 * for public libraries and code shared with the browser.
 */
import * as RegistrationStandard from "./10_services-and-layers.js"

export const RegistrationLayer = RegistrationStandard.layerNoDeps({
  maximumUsernameLength: 100
})

// Keep named imports for domain tags, Schemas, errors, and focused types. Do not
// add wrapper objects or classes merely to manufacture dotted syntax.
// Name top-level bindings for stand-alone Layers with a *Layer suffix (e.g.
// RegistrationLayer); inside an implementation module use `layer` / `layerNoDeps`.
// Prefer these descriptive names over *Live, Default, or a generic Layer* prefix.
