import { createServer, createConnection, type Socket } from "node:net"
import { Redacted } from "effect"

// Only used in front of this test's local, disposable PostgreSQL. Pass through the
// startup / auth exchange as usual, then drop the first durable COMMIT response.
const command = Buffer.from([0x43, 0, 0, 0, 11, ...Buffer.from("COMMIT\0")])

export const proxy = async (target: Redacted.Redacted<string>) => {
  const url = new URL(Redacted.value(target))

  if (url.hostname !== "127.0.0.1") {
    throw new Error("Expected the disposable server on loopback")
  }

  const port = Number(url.port)
  let dropped = false
  let disabled = false
  const sockets = new Set<Socket>()

  const server = createServer((client) => {
    if (disabled) {
      client.destroy()

      return
    }

    const upstream = createConnection({ port, host: "127.0.0.1" })

    const close = () => {
      sockets.delete(client)
      sockets.delete(upstream)
      client.destroy()
      upstream.destroy()
    }

    for (const socket of [client, upstream]) {
      sockets.add(socket)
      socket.on("error", close)
      socket.on("close", close)
    }

    client.pipe(upstream)
    let tail = Buffer.alloc(0)

    upstream.on("data", (data: Buffer) => {
      const buffer = Buffer.concat([tail, data])

      if (!dropped && buffer.includes(command)) {
        dropped = true
        close()

        return
      }

      // Retain a possible partial command header across TCP segments.
      let n = Math.min(buffer.length, command.length - 1)

      while (n && !buffer.subarray(-n).equals(command.subarray(0, n))) {
        n--
      }

      tail = buffer.subarray(buffer.length - n)
      client.write(buffer.subarray(0, buffer.length - n))
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })

  const address = server.address()

  if (!address || typeof address === "string") {
    server.close()
    throw new Error("Expected a loopback port")
  }

  url.port = String(address.port)

  return {
    url: Redacted.make(url.href),
    dropped: () => dropped,
    disable: (offline: boolean) => {
      disabled = offline

      if (offline) {
        for (const socket of sockets) {
          socket.destroy()
        }
      }
    },
    close: () => {
      for (const socket of sockets) {
        socket.destroy()
      }

      server.close()
    }
  }
}
