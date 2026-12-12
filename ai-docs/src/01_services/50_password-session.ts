/**
 * @title Historical password/session HTTP wiring (reference only)
 *
 * This auth integration lives outside effect-jobs. Its session, password, SQL
 * pool, limiter and trusted-ingress adapters are unavailable in this checkout.
 * The composition below is a wiring sketch; consult the owning auth project
 * for actual imports, current capabilities, and failure/telemetry contracts.
 *
 * Host-owned pool -> SQL adapter -> password/session HTTP Layers
 * Host-owned limiter and attested ingress -> password/session HTTP Layers
 * Password/session HTTP Layers -> API handler -> one host-owned installation
 *
 * The host owns migrations and the durable-job consumer. Reuse the handler for
 * the installation lifetime; await handler disposal before closing the pool.
 */
