import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as MutableRef from "effect/MutableRef"
import * as Option from "effect/Option"
import { useEffect, useRef, type RefObject } from "react"
import { required } from "../illustrations/Required.ts"
import type { Variant } from "./VisualState.ts"
interface Connection {
  readonly id: string
  readonly from: string
  readonly to: string
  readonly color: string
  readonly at: number
  readonly label: string
  readonly lane?: number
}
export const connectionMap: Record<Variant, ReadonlyArray<Connection>> = {
  overview: [
    {
      id: "request",
      from: "client",
      to: "api",
      color: "#64aaff",
      at: 1,
      label: "POST /orders",
      lane: -1
    },
    {
      id: "save",
      from: "api",
      to: "database",
      color: "#64aaff",
      at: 2,
      label: "order + job"
    },
    {
      id: "response",
      from: "api",
      to: "client",
      color: "#69c6a5",
      at: 3,
      label: "201 Created",
      lane: 1
    },
    { id: "claim", from: "job", to: "worker", color: "#e7bd65", at: 4, label: "job" },
    { id: "send", from: "worker", to: "email", color: "#b39aff", at: 5, label: "mail" }
  ],
  transaction: [{ id: "claim", from: "job", to: "worker", color: "#e7bd65", at: 4, label: "job" }],
  handoff: [
    {
      id: "confirmation",
      from: "origin",
      to: "confirmation",
      color: "#b39aff",
      at: 1,
      label: "job"
    },
    {
      id: "invoice",
      from: "origin",
      to: "invoice",
      color: "#e7bd65",
      at: 1,
      label: "job"
    },
    {
      id: "delivery",
      from: "invoice",
      to: "delivery",
      color: "#69c6a5",
      at: 3,
      label: "job"
    }
  ]
}

/** Native SVG measurement/rAF FFI. React owns nodes and all semantic playback state. */
export const useGeometry = (
  root: RefObject<HTMLElement | null>,
  connections: ReadonlyArray<Connection>,
  playback: {
    readonly step: number
    readonly revision: number
    readonly enabled: boolean
    readonly running: boolean
  },
  advance: () => void
) => {
  const { step, revision, enabled, running } = playback
  const onAdvance = useRef(MutableRef.make(advance)).current
  const progress = useRef(MutableRef.make(0)).current
  MutableRef.set(onAdvance, advance)

  useEffect(() => {
    return Option.fromNullishOr(root.current).pipe(
      Option.map((element) => {
        const stage = required(element.querySelector(".jv-stage"), "stage")
        const node = (name: string) => required(element.querySelector(`[data-node="${name}"]`), name)
        const path = (id: string) => required(element.querySelector(`[data-connection="${id}"]`), id)

        const layout = () => {
          const box = stage.getBoundingClientRect()

          required(element.querySelector(".jv-wires"), "wires").setAttribute(
            "viewBox",
            `0 0 ${box.width} ${box.height}`
          )

          Array.forEach(connections, (connection) => {
            const from = node(connection.from).getBoundingClientRect()
            const to = node(connection.to).getBoundingClientRect()

            const horizontal =
              Math.abs(to.left - from.left) > from.width * 0.6 &&
              !(to.top >= from.bottom + 10 && to.left < from.right)

            const lane = connection.lane ?? 0

            const d = Boolean.match(horizontal, {
              onTrue: () => {
                const offset = lane * Math.min(34, Math.min(from.height, to.height) / 4)

                const [start, end] = Boolean.match(to.left > from.left, {
                  onTrue: () => [from.right, to.left] as const,
                  onFalse: () => [from.left, to.right] as const
                })

                const x1 = start - box.left
                const x2 = end - box.left
                const y1 = from.top + from.height / 2 + offset - box.top
                const y2 = to.top + to.height / 2 + offset - box.top
                const bend = (x1 + x2) / 2

                return `M${x1} ${y1} C${bend} ${y1} ${bend} ${y2} ${x2} ${y2}`
              },
              onFalse: () => {
                const offset = lane * Math.min(34, Math.min(from.width, to.width) / 4)

                const [start, end] = Boolean.match(to.top > from.top, {
                  onTrue: () => [from.bottom, to.top] as const,
                  onFalse: () => [from.top, to.bottom] as const
                })

                const x1 = from.left + from.width / 2 + offset - box.left
                const x2 = to.left + to.width / 2 + offset - box.left
                const y1 = start - box.top
                const y2 = end - box.top
                const bend = (y1 + y2) / 2

                return `M${x1} ${y1} C${x1} ${bend} ${x2} ${bend} ${x2} ${y2}`
              }
            })

            path(connection.id).setAttribute("d", d)
          })
        }

        const observer = new ResizeObserver(layout)
        observer.observe(stage)
        element.querySelectorAll("[data-node]").forEach((item) => observer.observe(item))
        layout()

        return () => observer.disconnect()
      }),
      Option.getOrUndefined
    )
  }, [root, connections])

  useEffect(() => {
    MutableRef.set(progress, 0)
    root.current?.querySelectorAll("[data-packet]").forEach((packet) => packet.setAttribute("opacity", "0"))
  }, [root, connections, step, revision, enabled])

  useEffect(() => {
    return Option.fromNullishOr(root.current).pipe(
      Option.filter(() => running),
      Option.map((element) => {
        const packets = Array.map(connections, (connection) => ({
          connection,
          path: required(
            element.querySelector<SVGPathElement>(`[data-connection="${connection.id}"]`),
            connection.id
          ),
          packet: required(element.querySelector(`[data-packet="${connection.id}"]`), connection.id)
        }))

        const visible = Array.filter(packets, (item) => enabled && item.connection.at === step + 1)
        const previous = MutableRef.make<number | undefined>(undefined)

        const tick = (now: number): void => {
          // A frame already queued can run before React cleans up after disconnection.
          Boolean.match(element.isConnected, {
            onFalse: () => undefined,
            onTrue: () => {
              const last = MutableRef.getAndSet(previous, now) ?? now

              const position = MutableRef.updateAndGet(
                progress,
                (value) => value + Math.min(now - last, 100) / 1300
              )

              Boolean.match(position >= 1, {
                onTrue: () => MutableRef.get(onAdvance)(),
                onFalse: () => {
                  Array.forEach(visible, (item) => {
                    const point = item.path.getPointAtLength(item.path.getTotalLength() * position)
                    item.packet.setAttribute("transform", `translate(${point.x} ${point.y})`)
                    item.packet.setAttribute("opacity", String(Math.min(1, position * 8, (1 - position) * 8)))
                  })

                  MutableRef.set(frame, requestAnimationFrame(tick))
                }
              })
            }
          })
        }

        const frame = MutableRef.make(requestAnimationFrame(tick))

        return () => cancelAnimationFrame(MutableRef.get(frame))
      }),
      Option.getOrUndefined
    )
  }, [root, connections, step, revision, enabled, running])
}
