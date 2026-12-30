import * as Array from "effect/Array"
import * as MutableRef from "effect/MutableRef"
import * as Option from "effect/Option"
import { useEffect, useState, useEffectEvent, type RefObject } from "react"

/** Browser observation FFI. Each mounted island owns its observers and listeners. */
export const useVisibility = (
  root: RefObject<HTMLElement | null>,
  reconnect: () => void,
  motionChange: () => void
) => {
  const [environment, setEnvironment] = useState({
    ready: false,
    visible: false,
    reduced: false
  })

  const onReconnect = useEffectEvent(reconnect)
  const onMotionChange = useEffectEvent(motionChange)

  useEffect(
    () =>
      Option.match(Option.fromNullishOr(root.current), {
        onNone: () => undefined,
        onSome: (element) => {
          const motion = matchMedia("(prefers-reduced-motion: reduce)")
          const intersecting = MutableRef.make(false)

          const update = () =>
            setEnvironment({
              ready: true,
              visible: element.isConnected && MutableRef.get(intersecting) && !document.hidden,
              reduced: motion.matches
            })

          const observer = new IntersectionObserver((entries) => {
            MutableRef.set(
              intersecting,
              Array.some(entries, (entry) => entry.isIntersecting)
            )

            update()
          })

          const disconnect = () => {
            MutableRef.set(intersecting, false)
            observer.unobserve(element)
            update()
          }

          const connect = () => {
            onReconnect()
            observer.observe(element)
            update()
          }

          element.addEventListener("playback-disconnect", disconnect)
          element.addEventListener("playback-connect", connect)
          observer.observe(element)
          document.addEventListener("visibilitychange", update)

          const changed = () => {
            onMotionChange()
            update()
          }

          motion.addEventListener("change", changed)
          update()

          return () => {
            element.removeEventListener("playback-disconnect", disconnect)
            element.removeEventListener("playback-connect", connect)
            observer.disconnect()
            document.removeEventListener("visibilitychange", update)
            motion.removeEventListener("change", changed)
          }
        }
      }),
    [root]
  )

  return environment
}
