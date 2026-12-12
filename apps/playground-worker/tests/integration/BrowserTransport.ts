import { Signal } from "@effect-jobs/playground-contracts/LiveProtocol"
import type { Page } from "@playwright/test"
import { Option, Schema } from "effect"

declare global {
  interface Window {
    qualificationSockets: WebSocket[]
  }
}

const parseSignal = Schema.decodeOption(Schema.fromJsonString(Signal))

export const browserTransport = () => {
  const errors: string[] = []
  const cspErrors: string[] = []
  const network: Array<{ path: string; status: number }> = []
  const websocketEvents: string[] = []
  const liveFrames: Array<Omit<Signal, "sandbox">> = []
  const counts = { sockets: 0, frames: 0, reads: 0 }

  const observe = async (page: Page) => {
    // Keep references for a real disconnect without stubbing the server or protocol.
    await page.addInitScript(() => {
      const Native = window.WebSocket
      window.qualificationSockets = []

      window.WebSocket = class extends Native {
        constructor(...args: ConstructorParameters<typeof WebSocket>) {
          super(...args)
          window.qualificationSockets.push(this)
        }
      }
    })

    page.on("pageerror", (error) => errors.push(error.message))

    page.on("console", (message) => {
      if (/content security policy/i.test(message.text())) {
        cspErrors.push(message.text())
      }
    })

    page.on("websocket", (socket) => {
      counts.sockets++
      websocketEvents.push("opened")
      socket.on("close", () => websocketEvents.push("closed"))

      socket.on("framereceived", (event) => {
        const signal = parseSignal(String(event.payload))

        if (Option.isSome(signal)) {
          const { kind, reason, sequence } = signal.value
          liveFrames.push({ kind, reason, sequence })
          counts.frames++
        }
      })
    })

    page.on("response", (response) => {
      const path = new URL(response.url()).pathname

      if (path.startsWith("/api/")) {
        network.push({ path, status: response.status() })
      }
    })

    page.on("request", (request) => {
      if (/^\/api\/(demo\/)?jobs$/.test(new URL(request.url()).pathname)) {
        counts.reads++
      }
    })
  }

  return { observe, counts, errors, cspErrors, network, websocketEvents, liveFrames }
}
