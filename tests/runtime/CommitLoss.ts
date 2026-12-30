import { createServer, createConnection, type Socket } from "node:net"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as MutableRef from "effect/MutableRef"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"

// Only used in front of this test's local, disposable PostgreSQL. Pass through the
// startup / auth exchange as usual, then drop the first durable COMMIT response.
const command = Buffer.from([0x43, 0, 0, 0, 11, ...Buffer.from("COMMIT\0")])

// Retain the longest possible partial command header across TCP segments.
const partialLength = (buffer: Buffer) =>
  Option.getOrElse(
    Array.findLast(
      Array.range(1, command.length - 1),
      (n) => n <= buffer.length && buffer.subarray(-n).equals(command.subarray(0, n))
    ),
    () => 0
  )

export const proxy = Effect.fnUntraced(function* (target: Redacted.Redacted<string>) {
  const url = new URL(Redacted.value(target))

  yield* Effect.die(new Error("Expected the disposable server on loopback")).pipe(
    Effect.when(Effect.succeed(url.hostname !== "127.0.0.1"))
  )

  const port = Number(url.port)
  const dropped = MutableRef.make(false)
  const disabled = MutableRef.make(false)
  const sockets = new Set<Socket>()
  const disconnect = () => Array.forEach(sockets, (socket) => socket.destroy())

  const connect = (client: Socket) => {
    const upstream = createConnection({ port, host: "127.0.0.1" })

    const close = () => {
      sockets.delete(client)
      sockets.delete(upstream)
      client.destroy()
      upstream.destroy()
    }

    Array.forEach([client, upstream], (socket) => {
      sockets.add(socket)
      socket.on("error", close)
      socket.on("close", close)
    })

    client.pipe(upstream)
    const tail = MutableRef.make<Buffer>(Buffer.alloc(0))

    upstream.on("data", (data: Buffer) => {
      const buffer = Buffer.concat([MutableRef.get(tail), data])

      Boolean.match(!MutableRef.get(dropped) && buffer.includes(command), {
        onTrue: () => {
          MutableRef.set(dropped, true)
          close()
        },
        onFalse: () => {
          const end = buffer.length - partialLength(buffer)
          MutableRef.set(tail, buffer.subarray(end))
          client.write(buffer.subarray(0, end))
        }
      })
    })
  }

  const server = createServer((client) =>
    Boolean.match(MutableRef.get(disabled), {
      onTrue: () => client.destroy(),
      onFalse: () => connect(client)
    })
  )

  yield* Effect.callback<void>((resume) => {
    server.once("error", (error) => resume(Effect.die(error)))
    server.listen(0, "127.0.0.1", () => resume(Effect.void))
  })

  const address = yield* Option.fromNullishOr(server.address()).pipe(
    Option.filter((address) => typeof address !== "string"),
    Option.match({
      onNone: () => {
        server.close()

        return Effect.die(new Error("Expected a loopback port"))
      },
      onSome: (address) => Effect.succeed(address)
    })
  )

  // oxlint-disable-next-line effect-jobs/no-mutation -- The URL port setter preserves escaped credentials and connection options.
  url.port = String(address.port)

  const wasDropped = () => MutableRef.get(dropped)

  const disable = (offline: boolean) => {
    MutableRef.set(disabled, offline)
    Boolean.match(offline, { onTrue: disconnect, onFalse: () => undefined })
  }

  const close = () => {
    disconnect()
    server.close()
  }

  return {
    url: Redacted.make(url.href),
    dropped: wasDropped,
    disable,
    close
  }
})
