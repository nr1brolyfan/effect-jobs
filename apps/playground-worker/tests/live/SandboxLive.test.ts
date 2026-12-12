// @effect-diagnostics unstableApiUsage:off
import { describe, expect, it } from "vitest"
import { Cause, Effect, Exit } from "effect"
import * as HttpResponse from "effect/http/HttpServerResponse"
import * as Fixtures from "@effect-jobs/playground-contracts/Fixtures"
import { limits } from "@effect-jobs/playground-contracts/Sandbox"
import { liveLimits } from "@effect-jobs/playground-contracts/LiveProtocol"
import { PlaygroundError } from "@effect-jobs/playground-contracts/Services"
import { controls, setupLive } from "./NativeLiveUnit.js"

const now = 1_800_000_000_000
const ref = Fixtures.sandbox.ref
const setup = (options: Omit<Parameters<typeof setupLive>[0], "now"> = {}) =>
  setupLive({ ...options, now })
type Probe = Awaited<ReturnType<typeof setup>>
const ack = (probe: Probe, sequence: number) =>
  probe.run(
    probe.object.webSocketMessage(probe.socket, JSON.stringify({ kind: "ack", sequence }))
  )
const request = (path = "/api/changes", origin = "https://example.test") =>
  new Request(`https://example.test${path}`, {
    headers: { Origin: origin, Upgrade: "websocket", Cookie: "__Host-playground=unit" }
  })

const canary = "synthetic-private-authority-detail"
const failures = [
  { channel: "typed", effect: Effect.fail(new PlaygroundError({ code: "unavailable" })) },
  { channel: "defect", effect: Effect.die(canary) },
  {
    channel: "mixed",
    effect: Effect.failCause(
      Cause.combine(
        Cause.fail(new PlaygroundError({ code: "sandbox-expired" })),
        Cause.die(canary)
      )
    )
  }
]

const holdAuthority = () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  return {
    effect: Effect.sync(() => entered.resolve()).pipe(
      Effect.andThen(Effect.promise(() => release.promise))
    ),
    entered: entered.promise,
    release: release.resolve
  }
}

describe("hibernating live authority", () => {
  it.each(failures)(
    "projects $channel admission failure as the existing unavailable response",
    async (failure) => {
      const probe = await setup({ viewers: false })
      controls.admission = failure.effect
      const exit = await probe.fetch(request())
      const response = HttpResponse.toWeb(Effect.runSync(exit))
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ code: "unavailable" })
      expect(controls.authorizations).toBe(1)
      expect(probe.messages).toEqual([])
      expect(probe.alarm()).toBeNull()
    }
  )

  it("uses the demo readiness path and refuses a foreign Origin before authority", async () => {
    const probe = await setup({ viewers: false })
    expect(
      Effect.runSync(
        await probe.fetch(request("/api/demo/changes", "https://foreign.test"))
      ).status
    ).toBe(400)
    expect(controls.authorizations).toBe(0)
    const response = HttpResponse.toWeb(
      Effect.runSync(await probe.fetch(request("/api/demo/changes")))
    )
    expect(controls.authorizations).toBe(1)
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ code: "unavailable" })
  })

  it("times out authority on the Effect clock and preserves interruption as cancellation", async () => {
    const probe = await setup({ viewers: false })
    const blocked = holdAuthority()
    controls.admission = blocked.effect
    const pending = probe.fetch(request())
    await blocked.entered
    await probe.advance(2_000)
    const response = HttpResponse.toWeb(Effect.runSync(await pending))
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ code: "unavailable" })

    for (const cause of [
      Cause.interrupt(41),
      Cause.combine(Cause.interrupt(42), Cause.die(canary))
    ]) {
      controls.admission = Effect.failCause(cause)
      const exit = await probe.fetch(request())
      expect(
        Exit.isFailure(exit) && exit.cause.reasons.map((reason) => reason._tag)
      ).toEqual(cause.reasons.map((reason) => reason._tag))
      expect(Exit.isFailure(exit) && exit.cause.reasons[0]).toEqual(cause.reasons[0])
      expect(JSON.stringify(exit)).not.toContain(canary)
    }
    expect(probe.messages).toEqual([])
  })

  it("only reports expiry for an authoritative expiry or an elapsed view", async () => {
    const probe = await setup({ viewers: false })
    controls.admission = Effect.fail(new PlaygroundError({ code: "sandbox-expired" }))
    const expired = HttpResponse.toWeb(Effect.runSync(await probe.fetch(request())))
    expect(expired.status).toBe(403)
    expect(await expired.json()).toEqual({ code: "sandbox-expired" })

    controls.admission = Effect.fail(new PlaygroundError({ code: "not-found" }))
    const denied = HttpResponse.toWeb(Effect.runSync(await probe.fetch(request())))
    expect(denied.status).toBe(503)
    expect(await denied.json()).toEqual({ code: "unavailable" })

    controls.admission = undefined
    controls.expiresAt = now
    const elapsed = HttpResponse.toWeb(Effect.runSync(await probe.fetch(request())))
    expect(elapsed.status).toBe(403)
    expect(await elapsed.json()).toEqual({ code: "sandbox-expired" })
    expect(probe.messages).toEqual([])
  })

  it.each(failures)(
    "keeps viewers and dirty work on a $channel recheck failure",
    async (failure) => {
      const probe = await setup({ alarm: now })
      controls.recheck = failure.effect
      expect(Exit.isSuccess(await probe.alarmPass())).toBe(true)
      expect(probe.storage.get("dirty")).toBe(true)
      expect(probe.messages).toEqual([])
      expect(probe.closeCalls).toEqual([])
      expect(probe.alarm()).toBe(now + limits.reconciliationMillis)
      expect(probe.warnings).toEqual([["Sandbox live authority check unavailable"]])
      controls.recheck = undefined
      await probe.advance(limits.reconciliationMillis)
      expect(Exit.isSuccess(await probe.alarmPass())).toBe(true)
      expect(JSON.parse(probe.messages[0]!)).toEqual({
        kind: "invalidate",
        sandbox: ref,
        reason: "jobs-changed",
        sequence: 2
      })
      expect(probe.storage.get("dirty")).toBe(false)
    }
  )

  it.each([
    ["pure", Cause.interrupt(41), []],
    [
      "mixed",
      Cause.combine(Cause.interrupt(41), Cause.die(canary)),
      [[{ event: "playground.wake.failed", outcome: "mixed-interruption" }]]
    ]
  ] as const)(
    "keeps dirty state and durable progress on %s interruption",
    async (_kind, cause, warnings) => {
      const probe = await setup({ alarm: now })
      controls.recheck = Effect.failCause(cause)
      const exit = await probe.alarmPass()
      expect(
        Exit.isFailure(exit) && exit.cause.reasons.map((reason) => reason._tag)
      ).toEqual(cause.reasons.map((reason) => reason._tag))
      expect(JSON.stringify(exit)).not.toContain(canary)
      expect(probe.storage.has("live:completed")).toBe(false)
      expect(probe.storage.get("dirty")).toBe(true)
      expect(probe.closeCalls).toEqual([])
      expect(probe.warnings).toEqual(warnings)
    }
  )

  it("keeps the existing viewer on timeout, then uses local expiry even without authority", async () => {
    const probe = await setup({ alarm: now, expiresAt: now + 3_000 })
    const blocked = holdAuthority()
    controls.recheck = blocked.effect
    const pass = probe.alarmPass()
    await blocked.entered
    await probe.advance(2_000)
    expect(Exit.isSuccess(await pass)).toBe(true)
    expect(probe.closeCalls).toEqual([])
    expect(probe.storage.get("dirty")).toBe(true)
    expect(probe.alarm()).toBe(now + 3_000)

    controls.recheck = Effect.die(canary)
    await probe.advance(1_000)
    await probe.alarmPass()
    expect(probe.closes).toEqual([4003])
    expect(probe.events).not.toContain("send:attempt")
    expect(probe.alarm()).toBeNull()
  })

  it.each([{ expiresAt: now }, { current: false }])(
    "revokes confirmed unavailable authority %j",
    async (options) => {
      const probe = await setup({ ...options, alarm: now })
      await probe.alarmPass()
      expect(probe.closes).toEqual([4003])
      expect(probe.messages).toEqual([])
      expect(probe.alarm()).toBeNull()
    }
  )
})

describe("hibernating live ACK and close", () => {
  it("sends a scoped ready signal and clears dirty before sending a later scoped invalidation", async () => {
    const probe = await setup({ viewers: false })
    expect(Effect.runSync(await probe.fetch(request())).status).toBe(101)
    expect(JSON.parse(probe.messages[0]!)).toEqual({
      kind: "ready",
      sandbox: ref,
      reason: "reconcile",
      sequence: 1
    })
    expect(probe.alarm()).toBe(now + limits.reconciliationMillis)
    await ack(probe, 1)
    probe.events.length = 0
    await probe.advance(limits.reconciliationMillis)
    await probe.alarmPass()
    expect(probe.events).toEqual(["dirty:false", "send:attempt", "send"])
    expect(JSON.parse(probe.messages[1]!)).toEqual({
      kind: "invalidate",
      sandbox: ref,
      reason: "jobs-changed",
      sequence: 2
    })
  })

  it("coalesces matching commits without postponing an earlier alarm or accepting a foreign generation", async () => {
    const probe = await setup({ alarm: now + 100 })
    await probe.run(probe.object.notifyCommitted(ref))
    await probe.run(
      probe.object.notifyCommitted({ ...ref, generation: ref.generation + 1 })
    )
    expect(probe.events).toEqual(["dirty:true"])
    expect(probe.alarm()).toBe(now + 100)
  })

  it.each([false, true])(
    "rearms for the exact pending deadline, including an unavailable recheck (%s)",
    async (unavailable) => {
      const deadline = now + 10
      const probe = await setup({
        alarm: now,
        pending: true,
        sentAt: deadline - liveLimits.ackMillis
      })
      if (unavailable) {
        controls.recheck = Effect.fail(new PlaygroundError({ code: "unavailable" }))
      }
      await probe.alarmPass()
      expect(probe.alarm()).toBe(deadline)
      expect(probe.closes).toEqual([])
      expect(probe.messages).toEqual([])
      await probe.advance(10)
      await probe.alarmPass()
      expect(probe.closes).toEqual([4008])
      expect(probe.alarm()).toBeNull()
    }
  )

  it.each([-1, 0, 1])(
    "classifies a matching ACK at deadline %+dms before alarm dispatch",
    async (offset) => {
      const probe = await setup({
        alarm: now + 100,
        pending: true,
        sentAt: now - liveLimits.ackMillis - offset
      })
      await ack(probe, 1)
      expect(probe.closes).toEqual(offset < 0 ? [] : [4008])
      expect(probe.attachment()).toMatchObject({ sequence: 1, pending: offset >= 0 })
    }
  )

  it("resamples time after a suspended recheck and fences an ACK queued behind the alarm", async () => {
    const probe = await setup({
      alarm: now,
      pending: true,
      sentAt: now - liveLimits.ackMillis + 1
    })
    const blocked = holdAuthority()
    controls.recheck = blocked.effect
    const pass = probe.alarmPass()
    await blocked.entered
    const queued = ack(probe, 1)
    await probe.advance(1)
    blocked.release()
    await pass
    await queued
    expect(probe.closeCalls).toEqual([4008])
    expect(probe.attachment()).toMatchObject({ pending: true })
    expect(probe.messages).toEqual([])
    expect(probe.alarm()).toBeNull()
  })

  it("uses fresh time for an invalidation's send and subsequent ACK window", async () => {
    const probe = await setup({ alarm: now })
    const blocked = holdAuthority()
    controls.recheck = blocked.effect
    const pass = probe.alarmPass()
    await blocked.entered
    await probe.advance(1_500)
    blocked.release()
    await pass
    expect(probe.attachment()).toMatchObject({ sentAt: now + 1_500, pending: true })
    await probe.advance(liveLimits.ackMillis - 1)
    await ack(probe, 2)
    expect(probe.closeCalls).toEqual([])
    expect(probe.attachment()).toMatchObject({ pending: false })
  })

  it("does not try to write a socket closed by the peer during authority I/O", async () => {
    const probe = await setup({ alarm: now })
    const blocked = holdAuthority()
    controls.recheck = blocked.effect
    const pass = probe.alarmPass()
    await blocked.entered
    probe.peerClose(true)
    const close = probe.run(probe.object.webSocketClose(probe.socket, 1000))
    blocked.release()
    await pass
    await close
    expect(probe.events).not.toContain("send:attempt")
    expect(probe.closeCalls).toEqual([1000])
    expect(probe.alarm()).toBeNull()
  })

  it("rejects mismatched acknowledgements without a second send or close", async () => {
    const probe = await setup({ alarm: now, sequence: 2, pending: true })
    await ack(probe, 1)
    expect(probe.closes).toEqual([4008])
    await ack(probe, 2)
    await probe.alarmPass()
    probe.peerClose(true)
    await probe.run(probe.object.webSocketClose(probe.socket, 4008))
    expect(probe.closeCalls).toEqual([4008])
    expect(probe.events).not.toContain("send:attempt")
    expect(probe.alarm()).toBeNull()
  })

  it("rejects sequence overflow on a separate open socket", async () => {
    const probe = await setup({ alarm: now, sequence: Number.MAX_SAFE_INTEGER })
    await probe.alarmPass()
    expect(probe.closeCalls).toEqual([4008])
    expect(probe.events).not.toContain("send:attempt")
  })

  it.each([
    { code: 1000, received: true, replies: [1000] },
    { code: 1005, received: true, replies: [undefined] },
    { code: 1006, received: false, replies: [] }
  ])("completes peer close $code and clears the last-viewer alarm", async (scenario) => {
    const probe = await setup({ alarm: now + 100 })
    probe.peerClose(scenario.received)
    await probe.run(probe.object.webSocketClose(probe.socket, scenario.code))
    expect(probe.closeCalls).toEqual(scenario.replies)
    expect(probe.socket.ws.readyState).toBe(3)
    expect(probe.alarm()).toBeNull()
  })

  it("fixture rejects sends after local close and records only one close frame", async () => {
    const probe = await setup()
    await probe.run(probe.socket.close(4008, "unit"))
    await expect(probe.run(probe.socket.send("must not be delivered"))).rejects.toThrow(
      TypeError
    )
    await probe.run(probe.socket.close(4003, "unit"))
    expect(probe.closeCalls).toEqual([4008, 4003])
    expect(probe.closes).toEqual([4008])
    expect(probe.messages).toEqual([])
  })
})
