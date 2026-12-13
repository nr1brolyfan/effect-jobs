import { Schema } from "effect"
import { Observation } from "./ObservationContract.ts"

const decode = Schema.decodeUnknownSync(Schema.Array(Observation), {
  onExcessProperty: "error"
})

const readTimeoutMillis = 2_000

// Loopback fixture transport only. Production Worker has no such route or RPC.
export const read = async (origin: string, remainingMillis = readTimeoutMillis) => {
  const response = await fetch(origin + "/_integration/queues", {
    signal: AbortSignal.timeout(Math.min(readTimeoutMillis, remainingMillis))
  })

  if (response.status !== 200) {
    throw new Error("Native observation transport failed")
  }

  return decode(await response.json())
}
