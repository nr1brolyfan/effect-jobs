import * as Array from "effect/Array"
import * as Option from "effect/Option"
import { describe, expect, it } from "vitest"
import { maximum, presentation } from "../../src/components/docs/VisualState.js"
import { drainTrace } from "../../src/components/docs/WorkerDrainTrace.js"
import { frames, stateOf } from "../../src/components/landing/Storyboard.js"

describe("landing storyboard contracts", () => {
  it("bounds execution to two slots and never assigns a slot twice", () => {
    Array.forEach(frames, (frame) => {
      const active = Array.filter(frame, (value) => stateOf(value) === "Running")
      expect(active.length).toBeLessThanOrEqual(2)
      expect(new Set(active).size).toBe(active.length)
      expect(frame).toHaveLength(4)
    })
  })

  it("persists the illustrated retry delay before a second claim and finishes finitely", () => {
    expect(Array.map(Array.take(Array.drop(frames, 4), 5), (frame) => frame[1])).toEqual(
      Array.makeBy(5, () => "Retrying")
    )

    expect(frames[9][1]).toBe("Running:0")
    expect(Option.getOrUndefined(Array.last(frames))).toEqual(Array.makeBy(4, () => "Succeeded"))

    // No terminal completion is depicted as becoming Active again.
    Array.forEach(Array.range(0, 3), (job) => {
      const completed = Array.dropWhile(frames, (frame) => frame[job] !== "Succeeded")
      expect(Array.every(completed, (frame) => frame[job] === "Succeeded")).toBe(true)
    })
  })
})

describe("documentation illustration contracts", () => {
  it("keeps expired-lease recovery separate from claim caps and slot usage", () => {
    const { frames, peak } = drainTrace({
      capacity: 8,
      limit: 16,
      workers: 3
    })

    expect(
      Option.getOrUndefined(
        Option.map(Array.get(frames, 1), (frame) => Array.map(frame.workers, (worker) => worker.packets))
      )
    ).toEqual(Array.makeBy(3, () => [{ kind: "recover", text: "≤16 leases" }]))

    expect(frames[2]).toMatchObject({ pending: 88, recovered: 24, expired: 0, active: 0 })
    expect(peak).toBe(24)
    expect(Option.getOrUndefined(Array.last(frames))).toMatchObject({ pending: 40, completed: 48, active: 0 })

    const claimed = Array.flatMap(frames, (frame) =>
      Array.flatMap(frame.workers, (worker) =>
        Array.map(
          Array.filter(worker.packets, (packet) => packet.kind === "claim"),
          (packet) => packet.text
        )
      )
    )

    expect(claimed).toHaveLength(48)
    expect(new Set(claimed).size).toBe(48)
  })

  it("confirmed rollback exposes neither record nor a claimable job", () => {
    Array.forEach([3, maximum("transaction")], (step) => {
      const view = presentation("transaction", step, "rollback")
      expect(view.labels["order"]).toBe("—")
      expect(view.labels["job"]).toBe("—")
      expect(view.labels["workerState"]).toBe("No job")
      expect(view.nodes["worker"]).toBe(false)
      expect(view.result).toBe("rollback")
    })
  })

  it("a worker cannot claim staged transaction data", () => {
    Array.forEach([0, 1, 2, 3], (step) => {
      expect(presentation("transaction", step, "commit").nodes["worker"]).toBe(false)
    })

    expect(presentation("transaction", 4, "commit").labels["workerState"]).toBe("Claimed")
  })

  it("submits invoice delivery while confirmation remains independent", () => {
    const view = presentation("handoff", 3, "commit")
    expect(view.labels["confirmationState"]).toBe("Running")
    expect(view.labels["invoiceState"]).toBe("Succeeded")
    expect(view.labels["deliveryState"]).toBe("Queued")
    expect(view.dim).toBe(false)
  })

  it("keeps the API response, external side effect and durable completion distinct", () => {
    expect(presentation("overview", 1, "commit").labels["response"]).toBe("Waiting for API")
    expect(presentation("overview", 1, "commit").labels["jobState"]).toBe("—")
    expect(presentation("overview", 2, "commit").labels["jobState"]).toBe("Queued")
    expect(presentation("overview", 3, "commit").labels["response"]).toBe("201 Created")
    expect(presentation("overview", 3, "commit").labels["emailState"]).toBe("—")
    expect(presentation("overview", 5, "commit").labels["emailState"]).toBe("Sent")
    expect(presentation("overview", 5, "commit").labels["jobState"]).toBe("Running")
    expect(presentation("overview", 6, "commit").labels["jobState"]).toBe("Succeeded")
  })
})
