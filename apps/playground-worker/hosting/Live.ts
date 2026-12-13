import { Ack, liveLimits, sameSandbox, type Signal } from "@effect-jobs/playground-contracts/LiveProtocol"
import type { SandboxView } from "@effect-jobs/playground-contracts/Sandbox"
import type { ServerWebSocket } from "bun"
import { Option, Schema } from "effect"

export interface Viewer {
  readonly sandbox: SandboxView
  sequence: number
  pendingUntil: number
}

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Ack), { onExcessProperty: "error" })

export const make = () => {
  const viewers = new Set<ServerWebSocket<Viewer>>()

  const send = (socket: ServerWebSocket<Viewer>, kind: Signal["kind"]) => {
    const data = socket.data

    const signal: Signal = {
      kind,
      sandbox: data.sandbox.ref,
      reason: "reconcile",
      sequence: ++data.sequence
    }

    data.pendingUntil = Date.now() + liveLimits.ackMillis

    if (socket.send(JSON.stringify(signal)) <= 0) {
      socket.close(1013)
    }
  }

  return {
    active: () => viewers.size > 0,
    reconcile: (current: SandboxView | undefined) => {
      const now = Date.now()

      for (const socket of viewers) {
        const data = socket.data

        if (!current || !sameSandbox(current.ref, data.sandbox.ref) || now >= data.sandbox.expiresAt) {
          socket.close(1001)
        } else if (data.pendingUntil === 0) {
          send(socket, "invalidate")
        } else if (now >= data.pendingUntil) {
          socket.close(1008)
        }
      }
    },
    websocket: {
      maxPayloadLength: liveLimits.messageBytes,
      idleTimeout: 20,
      open(socket: ServerWebSocket<Viewer>) {
        if (viewers.size >= liveLimits.viewers) {
          socket.close(1013)

          return
        }

        viewers.add(socket)
        send(socket, "ready")
      },
      message(socket: ServerWebSocket<Viewer>, message: string | Buffer) {
        const ack = decode(message)
        const data = socket.data

        if (Option.isNone(ack) || ack.value.sequence !== data.sequence || Date.now() >= data.pendingUntil) {
          socket.close(1008)

          return
        }

        data.pendingUntil = 0
      },
      close(socket: ServerWebSocket<Viewer>) {
        viewers.delete(socket)
      }
    }
  }
}
