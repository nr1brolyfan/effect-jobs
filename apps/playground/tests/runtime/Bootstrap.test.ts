import { afterEach, describe, expect, it, vi } from "vitest"
import { Cause, Effect, Exit, Fiber } from "effect"
import * as Fixtures from "@effect-jobs/playground-contracts/Fixtures"
import * as Cookies from "@effect-jobs/playground-contracts/Cookies"
import * as Mount from "../../src/features/jobs/Mount.js"

vi.mock("../../src/features/jobs/Mount.js", () => ({ mount: vi.fn() }))
vi.mock("effect", async (importOriginal) => {
  const effect = await importOriginal<typeof import("effect")>()
  return {
    ...effect,
    Effect: { ...effect.Effect, runFork: vi.fn(effect.Effect.runFork) }
  }
})

afterEach(() => {
  vi.resetAllMocks()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const browser = (pathname = "/jobs", cookie = "") => {
  const root = { textContent: "" }
  const window = new EventTarget()
  vi.stubGlobal("location", { origin: "http://localhost", pathname })
  vi.stubGlobal("document", { cookie, getElementById: () => root })
  vi.stubGlobal("window", window)
  return { root, window }
}

const bootstrap = async () => {
  vi.resetModules()
  const runFork = vi.mocked(Effect.runFork)
  await import("../../src/Client.js")
  expect(runFork).toHaveBeenCalledTimes(1)
  return runFork.mock.results[0]!.value
}

describe("playground browser bootstrap", () => {
  it("reports unsuccessful issuance once, without raw fetch diagnostics or replay", async () => {
    const { root } = browser()
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("synthetic-private-fetch-error"))
    const fiber = await bootstrap()
    await Effect.runPromise(Fiber.await(fiber))
    expect(root.textContent).toBe("Sandbox unavailable. Reload to reconcile authority.")
    expect(Mount.mount).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledTimes(1)
    expect(log.mock.calls[0]?.slice(1)).toEqual([
      "Playground bootstrap failed",
      { mode: "private", phase: "issue", failure: "unavailable" }
    ])
  })

  it("keeps the confirmed private describe-to-issue fallback", async () => {
    const csrf = Cookies.names("http://localhost", true).csrf
    const { root } = browser("/jobs", `${csrf}=synthetic-csrf`)
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ code: "sandbox-expired" }, { status: 401 }))
      .mockResolvedValueOnce(Response.json(Fixtures.sandbox))
    const fiber = await bootstrap()
    await Effect.runPromise(Fiber.await(fiber))
    expect(fetch.mock.calls.map((call) => call[0])).toEqual([
      "/api/sandbox",
      "/api/sandbox/issue"
    ])
    expect(Mount.mount).toHaveBeenCalledExactlyOnceWith(
      root,
      expect.any(Object),
      Fixtures.sandbox,
      { demo: false, liveUrl: "ws://localhost/api/changes" }
    )
  })

  it("uses the demo read route and sanitizes an unexpected mount failure", async () => {
    const { root } = browser("/demo/jobs/synthetic-job")
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json(Fixtures.sandbox))
    vi.mocked(Mount.mount).mockImplementation(() => {
      throw new Error("synthetic-private-mount-error")
    })
    const fiber = await bootstrap()
    await Effect.runPromise(Fiber.await(fiber))
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "/api/demo",
      expect.objectContaining({ method: "GET" })
    )
    expect(root.textContent).toBe("Public demo unavailable. Please reload to retry.")
    expect(log).toHaveBeenCalledTimes(1)
    expect(log.mock.calls[0]?.slice(1)).toEqual([
      "Playground bootstrap failed",
      { mode: "demo", phase: "mount", failure: "unexpected" }
    ])
  })

  it("aborts pending bootstrap on pagehide without a failure diagnostic", async () => {
    const { window } = browser()
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    const entered = Promise.withResolvers<AbortSignal>()
    vi.spyOn(globalThis, "fetch").mockImplementation(
      (_path, options) =>
        new Promise((_resolve, reject) => {
          const signal = options!.signal!
          signal.addEventListener("abort", () => reject(signal.reason), { once: true })
          entered.resolve(signal)
        })
    )
    const fiber = await bootstrap()
    const signal = await entered.promise
    window.dispatchEvent(new Event("pagehide"))
    const exit = await Effect.runPromise(Fiber.await(fiber))
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
    expect(signal.aborted).toBe(true)
    expect(log).not.toHaveBeenCalled()
    expect(Mount.mount).not.toHaveBeenCalled()
  })
})
