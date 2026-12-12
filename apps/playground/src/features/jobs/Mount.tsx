import type { SandboxView } from "@effect-jobs/playground-contracts/Sandbox"
import { RegistryContext } from "@effect/atom-react"
import { StrictMode, useEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import type { Client } from "./Adapter.js"
import { Dashboard } from "./Dashboard.js"
import * as Runtime from "./Runtime.js"

export const mount = (
  root: HTMLElement,
  client: Client,
  sandbox: SandboxView,
  options: Runtime.Options = {}
) => {
  let current: Runtime.Runtime | undefined
  const cleanups = new Set<Promise<void>>()

  const Session = () => {
    const [runtime, setRuntime] = useState<Runtime.Runtime>()

    useEffect(() => {
      const next = Runtime.make(client, sandbox, options)
      current = next
      setRuntime(next)

      return () => {
        if (current === next) {
          current = undefined
        }

        const closing = next.dispose()
        cleanups.add(closing)
        void closing.finally(() => cleanups.delete(closing))
      }
    }, [])

    return runtime ? (
      // oxlint-disable-next-line effecttsgo/unstable-api-usage -- Pinned atom-react 4.0.5 exposes only unstable providers; this supplies the Scope-owned registry.
      <RegistryContext.Provider value={runtime.registry}>
        <Dashboard runtime={runtime} demo={options.demo === true} />
        {/* oxlint-disable-next-line effecttsgo/unstable-api-usage -- Close the same pinned, Scope-owned Atom provider. */}
      </RegistryContext.Provider>
    ) : (
      <p role="status">Preparing dashboard…</p>
    )
  }

  const reactRoot = createRoot(root)

  reactRoot.render(
    <StrictMode>
      <Session />
    </StrictMode>
  )

  const dispose = async () => {
    window.removeEventListener("pagehide", pagehide)
    reactRoot.unmount()
    await Promise.all(cleanups)
  }

  const pagehide = () => {
    void dispose()
  }

  window.addEventListener("pagehide", pagehide, { once: true })

  return {
    get runtime() {
      if (!current) {
        throw new Error("Dashboard is not mounted")
      }

      return current
    },
    dispose
  }
}
