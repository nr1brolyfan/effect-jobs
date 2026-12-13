import assert from "node:assert/strict"
import { qualifyRollback } from "./Rollback.mjs"
import { qualify, drain } from "./Transaction.mjs"

const { PROBE_URL, DRIVER_VERSION } = process.env
assert(PROBE_URL && DRIVER_VERSION)
await qualify(PROBE_URL)
await drain(PROBE_URL)
await qualifyRollback(PROBE_URL, DRIVER_VERSION)
