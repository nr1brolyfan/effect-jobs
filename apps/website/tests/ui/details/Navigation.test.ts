import { SandboxRef } from "@effect-jobs/playground-contracts/Sandbox"
import { Effect, Exit, Schema, Scope } from "effect"
import { JobId } from "effect-jobs/JobId"
import * as AtomRegistry from "effect/reactivity/AtomRegistry"
/* oxlint-disable effecttsgo/unstable-api-usage -- Owner-selected Atom API is pinned to Effect 4.0.0. */
import { describe, expect, it, vi } from "vitest"
import * as Navigation from "../../../../playground/src/features/jobs/details/Navigation.js"

const sandbox = Schema.decodeSync(SandboxRef)({ sandboxId: "synthetic", generation: 2 })
const jobId = Schema.decodeSync(JobId)("job a/#%")

const context: Navigation.JobReturnContext = {
  sandbox,
  filters: { state: "Dead" },
  view: "jobs",
  pageSize: 20,
  pageNumber: 3,
  cursors: [undefined, "cursor-two", "cursor-three"],
  scrollY: 650,
  selectedJobId: jobId
}

function browser(initial = "https://example.test/jobs") {
  const location = { href: initial }
  const listeners = new Map<string, Set<() => void>>()
  const entries = [initial]
  const states: unknown[] = []
  let index = 0
  const emit = (type: string) => listeners.get(type)?.forEach((fn) => fn())

  return {
    location,
    states,
    listeners,
    emit,
    history: {
      pushState: (state: unknown, _unused: string, url?: string | URL | null) => {
        entries.splice(index + 1)
        states.push(state)
        entries.push(new URL(String(url), location.href).href)
        index++
        location.href = entries[index]!
      },
      replaceState: (state: unknown, _unused: string, url?: string | URL | null) => {
        states.push(state)
        entries[index] = new URL(String(url), location.href).href
        location.href = entries[index]!
      },
      back: (dispatch = true) => {
        if (index > 0) {
          index--
          location.href = entries[index]!

          if (dispatch) {
            emit("popstate")
          }
        }
      },
      forward: () => {
        if (index + 1 >= entries.length) {
          return
        }

        location.href = entries[++index]!
        emit("popstate")
      }
    },
    addEventListener: (type: string, listener: () => void) => {
      const set = listeners.get(type) ?? new Set()
      set.add(listener)
      listeners.set(type, set)
    },
    removeEventListener: (type: string, listener: () => void) => {
      listeners.get(type)?.delete(listener)
    }
  }
}

describe("detail navigation in the existing Atom registry", () => {
  it("hydrates only single, valid shareable list filters", () => {
    for (const query of [
      "",
      "state=unknown",
      "state=Dead&state=Pending",
      "name=hidden&due=true",
      "search=bad%25term&queue=unknown&failure=NotAllowed&order=other",
      "search=first&search=second&from=2026-02-29",
      "from=2026-02-12&through=2026-02-11",
      "view=problems&generation=2&cursor=hidden",
      "resolution=unknown&needsAttention=false",
      "resolution=Open&resolution=Open&needsAttention=true&needsAttention=true"
    ]) {
      expect(Navigation.listStateFilters(new URL(`https://example.test/jobs?${query}`))).toEqual({})
    }

    expect(
      Navigation.listStateFilters(new URL("https://example.test/jobs?state=Pending&name=hidden&due=true"))
    ).toEqual({ state: "Pending" })

    expect(
      Navigation.listStateFilters(
        new URL("https://example.test/jobs?view=problems&state=Dead&resolution=Open")
      )
    ).toEqual({ state: "Dead", resolution: "Open" })

    expect(
      Navigation.listStateFilters(new URL("https://example.test/demo?view=problems&needsAttention=true"))
    ).toEqual({ needsAttention: true })
  })

  it("uses calendar day boundaries and restores the original query after exploring an order", () => {
    const port = browser(
      "https://example.test/demo?state=Dead&queue=playground-commerce&failure=card_expired&search=cus_6ZR3F5&from=2026-03-29&through=2026-03-29"
    )

    const filters = Navigation.listStateFilters(new URL(port.location.href))

    expect(filters).toEqual({
      state: "Dead",
      queue: "playground-commerce",
      failure: "card_expired",
      search: "cus_6ZR3F5",
      updatedFrom: new Date(2026, 2, 29).getTime(),
      updatedBefore: new Date(2026, 2, 30).getTime()
    })

    const saved = { ...context, filters }
    let current: Navigation.JobReturnContext = saved
    const registry = AtomRegistry.make()
    const scope = Scope.makeUnsafe()
    const restore = vi.fn()
    const relock = vi.fn()

    const nav = Effect.runSync(
      Navigation.make(registry, port, {
        mode: "demo",
        sandbox: () => sandbox,
        capture: () => current,
        relock,
        restore
      }).pipe(Scope.provide(scope))
    )

    try {
      nav.openFull(jobId)
      relock.mockClear()
      nav.openOrder("ORD-11038")
      expect(relock).toHaveBeenCalledOnce()
      expect(Navigation.listStateFilters(new URL(port.location.href))).toEqual({ order: "ORD-11038" })

      expect(restore).toHaveBeenCalledWith(
        expect.objectContaining({
          filters: { order: "ORD-11038" },
          pageNumber: 1,
          cursors: [undefined],
          selectedJobId: null
        }),
        ""
      )

      // Changing the order's filters must not overwrite the page that
      // originally opened the detail, even though both entries are lists.
      current = {
        ...context,
        filters: { order: "ORD-11038", state: "Completed" },
        pageNumber: 1,
        cursors: [undefined]
      }

      nav.syncList()
      expect(Navigation.listStateFilters(new URL(port.location.href))).toEqual(current.filters)
      port.history.back()
      expect(registry.get(nav.route)).toMatchObject({ _tag: "Detail", jobId })
      nav.close()
      expect(restore).toHaveBeenLastCalledWith(saved, "")
      expect(Navigation.listStateFilters(new URL(port.location.href))).toEqual(filters)
    } finally {
      Effect.runSync(Scope.close(scope, Exit.void))
      registry.dispose()
    }
  })

  it("parses encoded identities and refuses missing, repeated, foreign-mode or stale generations", () => {
    expect(
      Navigation.readRoute(
        new URL(Navigation.detailPath("private", jobId, 2), "https://example.test"),
        "private",
        sandbox
      )
    ).toEqual({ _tag: "Detail", mode: "private", jobId, generation: 2 })

    for (const path of [
      "/jobs/x",
      "/jobs/%zz?generation=2",
      "/jobs/x/y?generation=2",
      "/jobs/x?generation=2&generation=2",
      "/jobs/x?generation=2e0",
      "/demo/jobs/x?generation=2",
      "/jobs/x?generation=9007199254740992"
    ]) {
      expect(Navigation.readRoute(new URL(path, "https://example.test"), "private", sandbox)._tag).toBe(
        "Invalid"
      )
    }

    expect(
      Navigation.readRoute(new URL("https://example.test/jobs/x?generation=1"), "private", sandbox)._tag
    ).toBe("Stale")
  })

  it("preserves filters/cursors/page/scroll in memory and restores them after related navigation and Back", () => {
    const port = browser()
    const registry = AtomRegistry.make()
    const scope = Scope.makeUnsafe()
    const restored: Array<Navigation.JobReturnContext | null> = []
    let relocks = 0

    const nav = Effect.runSync(
      Navigation.make(registry, port, {
        mode: "private",
        sandbox: () => sandbox,
        capture: () => context,
        relock: () => {
          relocks++
        },
        restore: (saved) => restored.push(saved)
      }).pipe(Scope.provide(scope))
    )

    try {
      nav.openFull(jobId)
      expect(registry.get(nav.returnContext)).toEqual(context)
      expect(port.location.href).toContain("/jobs/job%20a%2F%23%25?generation=2")
      nav.related(Schema.decodeSync(JobId)("successor"))
      expect(port.location.href).toContain("/jobs/successor?generation=2")
      nav.close()
      expect(restored).toEqual([context])
      expect(new URL(port.location.href).searchParams.get("state")).toBe("Dead")
      expect(registry.get(nav.route)._tag).toBe("List")
      expect(port.states.every((state) => state === null)).toBe(true)
      expect(port.location.href).not.toContain("cursor")
      port.history.forward()
      expect(port.location.href).toContain("/jobs/successor?generation=2")
      nav.close()
      expect(restored).toEqual([context, context])
      expect(new URL(port.location.href).searchParams.get("state")).toBe("Dead")
      expect(relocks).toBeGreaterThanOrEqual(4)
    } finally {
      Effect.runSync(Scope.close(scope, Exit.void))
      registry.dispose()
    }

    expect(port.listeners.get("popstate")?.size).toBe(0)
    expect(port.listeners.get("pagehide")?.size).toBe(0)
  })

  it("replaces the restored status anchor when All jobs clears it and ignores detail sync", () => {
    const port = browser()
    const registry = AtomRegistry.make()
    const scope = Scope.makeUnsafe()
    let current = context
    const restored: Array<Navigation.JobReturnContext | null> = []

    const nav = Effect.runSync(
      Navigation.make(registry, port, {
        mode: "private",
        sandbox: () => sandbox,
        capture: () => current,
        relock: () => undefined,
        restore: (saved) => restored.push(saved)
      }).pipe(Scope.provide(scope))
    )

    try {
      nav.openFull(jobId)
      nav.close()

      current = {
        ...context,
        filters: {},
        pageNumber: 1,
        cursors: [undefined]
      }

      nav.syncList()
      expect(new URL(port.location.href).searchParams.get("state")).toBeNull()
      expect(new URL(port.location.href).searchParams.get("name")).toBeNull()
      expect(registry.get(nav.returnContext)?.filters).toEqual(current.filters)
      nav.openFull(jobId)
      const detailUrl = port.location.href
      nav.syncList()
      expect(port.location.href).toBe(detailUrl)
      nav.close()
      expect(restored.at(-1)).toEqual(current)
      expect(new URL(port.location.href).searchParams.get("state")).toBeNull()
    } finally {
      Effect.runSync(Scope.close(scope, Exit.void))
      registry.dispose()
    }
  })

  it.each(["private", "demo"] as const)(
    "normalizes legacy %s list URLs on entry and Back while retaining state",
    (mode) => {
      const path = mode === "demo" ? "/demo" : "/jobs"
      const port = browser(`https://example.test${path}?state=Dead&name=hidden&due=true#jobs`)
      const registry = AtomRegistry.make()
      const scope = Scope.makeUnsafe()
      const restored: Array<Navigation.JobReturnContext | null> = []
      const legacy = { ...context, filters: { state: "Dead" as const, name: "hidden" } }

      const nav = Effect.runSync(
        Navigation.make(registry, port, {
          mode,
          sandbox: () => sandbox,
          capture: () => legacy,
          relock: () => undefined,
          restore: (saved) => restored.push(saved)
        }).pipe(Scope.provide(scope))
      )

      try {
        expect(port.location.href).toBe(`https://example.test${path}?state=Dead#jobs`)
        nav.openFull(jobId)
        // Simulate a legacy history entry created before the toolbar was removed.
        port.history.back(false)
        const entry = new URL(port.location.href)
        entry.searchParams.set("name", "hidden")
        entry.searchParams.set("due", "1")
        port.history.replaceState(null, "", entry)
        port.emit("popstate")
        expect(new URL(port.location.href).searchParams.get("state")).toBe("Dead")
        expect(new URL(port.location.href).searchParams.has("name")).toBe(false)
        expect(new URL(port.location.href).searchParams.has("due")).toBe(false)
        expect(restored.at(-1)?.filters).toEqual({ state: "Dead" })
        expect(restored.at(-1)?.pageNumber).toBe(1)
        expect(restored.at(-1)?.cursors).toEqual([undefined])
      } finally {
        Effect.runSync(Scope.close(scope, Exit.void))
        registry.dispose()
      }
    }
  )

  it("does not restore a saved page on an unrelated list entry with the same URL", () => {
    const port = browser("https://example.test/jobs?generation=2&view=jobs&state=Dead")
    port.history.pushState(null, "", port.location.href)
    const registry = AtomRegistry.make()
    const scope = Scope.makeUnsafe()
    const restored: Array<Navigation.JobReturnContext | null> = []

    const nav = Effect.runSync(
      Navigation.make(registry, port, {
        mode: "private",
        sandbox: () => sandbox,
        capture: () => context,
        relock: () => undefined,
        restore: (saved) => restored.push(saved)
      }).pipe(Scope.provide(scope))
    )

    try {
      nav.openFull(jobId)
      port.history.back()
      port.history.back()
      expect(restored).toEqual([context, null])
      expect(registry.get(nav.returnContext)).toBeNull()
    } finally {
      Effect.runSync(Scope.close(scope, Exit.void))
      registry.dispose()
    }
  })

  it("uses the landed list filters when the URL no longer matches the saved page", () => {
    const port = browser()
    const registry = AtomRegistry.make()
    const scope = Scope.makeUnsafe()
    const restore = vi.fn()

    const nav = Effect.runSync(
      Navigation.make(registry, port, {
        mode: "private",
        sandbox: () => sandbox,
        capture: () => context,
        relock: () => undefined,
        restore
      }).pipe(Scope.provide(scope))
    )

    try {
      nav.openFull(jobId)
      port.history.back(false)
      const url = new URL(port.location.href)
      url.searchParams.delete("state")
      url.searchParams.set("view", "problems")
      url.searchParams.set("resolution", "Open")
      port.history.replaceState(null, "", url)
      port.emit("popstate")
      expect(restore).toHaveBeenCalledExactlyOnceWith(null, expect.stringContaining("Showing the first page"))

      expect(Navigation.listStateFilters(new URL(port.location.href))).toEqual({
        resolution: "Open"
      })

      expect(registry.get(nav.returnContext)).toBeNull()
    } finally {
      Effect.runSync(Scope.close(scope, Exit.void))
      registry.dispose()
    }
  })

  it("direct demo links return to demo and stale scopes clear anchors without retargeting jobs", () => {
    const port = browser("https://example.test/demo/jobs/source?generation=2")
    const registry = AtomRegistry.make()
    const scope = Scope.makeUnsafe()
    let current = sandbox
    let restored: Navigation.JobReturnContext | null | undefined

    const nav = Effect.runSync(
      Navigation.make(registry, port, {
        mode: "demo",
        sandbox: () => current,
        capture: () => context,
        relock: () => undefined,
        restore: (value) => {
          restored = value
        }
      }).pipe(Scope.provide(scope))
    )

    try {
      nav.close()
      expect(port.location.href).toBe("https://example.test/demo")
      expect(restored).toBeNull()
      nav.openFull(jobId)
      current = { ...sandbox, generation: 3 }
      nav.scopeChanged()
      expect(registry.get(nav.returnContext)).toBeNull()
      expect(registry.get(nav.route)._tag).toBe("Stale")
      nav.related(jobId)
      expect(port.location.href).toContain("generation=2")
      nav.close()
      expect(port.location.href).toBe("https://example.test/demo")
      port.emit("pagehide")
      expect(registry.get(nav.returnContext)).toBeNull()
    } finally {
      Effect.runSync(Scope.close(scope, Exit.void))
      registry.dispose()
    }
  })

  it("projects return state and bounds stale deep-page recovery without retaining payloads", () => {
    const wide = {
      ...context,
      payload: "sensitive",
      filters: { ...context.filters, plaintext: "sensitive" },
      cursors: Array.from({ length: 101 }, () => "cursor"),
      pageNumber: 101
    }

    const saved = Navigation.captureReturnContext(wide)
    expect(saved).not.toHaveProperty("payload")
    expect(saved.filters).not.toHaveProperty("plaintext")
    expect(saved.pageNumber).toBe(1)
    expect(saved.cursors).toEqual([undefined])
    wide.cursors[0] = "changed"
    expect(saved.cursors).toEqual([undefined])
  })

  it("revokes same-generation sandbox replacements and pagehide without exposing detail slots", () => {
    const port = browser("https://example.test/jobs/source?generation=2")
    const registry = AtomRegistry.make()
    const scope = Scope.makeUnsafe()
    let current = sandbox

    const nav = Effect.runSync(
      Navigation.make(registry, port, {
        mode: "private",
        sandbox: () => current,
        capture: () => context,
        relock: () => undefined,
        restore: () => undefined
      }).pipe(Scope.provide(scope))
    )

    try {
      current = Schema.decodeSync(SandboxRef)({
        sandboxId: "another-sandbox",
        generation: 2
      })

      nav.scopeChanged()
      expect(registry.get(nav.route)._tag).toBe("Stale")
      nav.openFull(jobId)
      expect(port.location.href).toBe("https://example.test/jobs/source?generation=2")
      port.emit("popstate")
      expect(registry.get(nav.route)._tag).toBe("Stale")
      nav.close()
      current = sandbox
      nav.openFull(jobId)
      port.emit("pagehide")
      expect(registry.get(nav.route)._tag).toBe("Stale")
      expect(registry.get(nav.returnContext)).toBeNull()
    } finally {
      Effect.runSync(Scope.close(scope, Exit.void))
      registry.dispose()
    }

    const before = port.location.href
    nav.openFull(jobId)
    nav.close()
    expect(port.location.href).toBe(before)
  })
})
