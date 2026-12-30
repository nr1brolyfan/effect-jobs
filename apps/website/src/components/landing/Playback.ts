import * as Arr from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as MutableRef from "effect/MutableRef"
import * as Number from "effect/Number"
import * as Option from "effect/Option"
import { createElement, useEffect, useLayoutEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { required } from "../illustrations/Required.js"
import { PlaybackClock, transactionStages, workerStages, codeOperations } from "./PlaybackClock.js"
import type { SceneKind, CodeOperation } from "./PlaybackClock.js"

type Outcome = "commit" | "rollback"

const when = <A>(enabled: boolean, run: () => A) =>
  Boolean.match(enabled, { onTrue: run, onFalse: () => undefined })

// oxlint-disable-next-line effect-jobs/no-global-time -- Partial frames need the same time origin as requestAnimationFrame.
const frameTime = () => performance.now()

const position = (moving: Animation, elapsed: number) => {
  // oxlint-disable-next-line effect-jobs/no-mutation -- Web Animations exposes seeking through the currentTime setter.
  moving.currentTime = elapsed
}

const useCell = <A>(initial: A) => useState(() => MutableRef.make(initial))[0]

const scenes = (root: HTMLElement | null) => {
  const main = root?.closest("main")

  return Option.all({
    main: Option.fromNullishOr(main),
    tx: Option.fromNullishOr(main?.querySelector<HTMLElement>("#transaction")),
    execution: Option.fromNullishOr(main?.querySelector<HTMLElement>("#handler"))
  })
}

/** One RAF clock owns phase timing, countdowns and the paused Web Animation.
 * Observers, DOM events and Web Animations are owned browser FFI. */
export default function Playback() {
  const root = useRef<HTMLDivElement>(null)
  const animation = useCell<Animation | null>(null)
  const [transaction] = useState(() => new PlaybackClock(transactionStages))
  const [worker] = useState(() => new PlaybackClock(workerStages))
  const [outcome, setOutcome] = useState<Outcome>("commit")
  const selectedOutcome = useCell<Outcome>("commit")
  const [, render] = useState(0)

  const [portals, setPortals] = useState<{
    transaction: HTMLElement
    worker: HTMLElement
  } | null>(null)

  const [environment, setEnvironment] = useState({
    ready: false,
    reduced: false,
    transactionVisible: false,
    workerVisible: false
  })

  const operations = useRef(new Map<HTMLElement, CodeOperation>())
  const seekRef = useCell<((kind: SceneKind, phase: number) => void) | null>(null)
  const tickRef = useCell<((now: number) => void) | null>(null)
  const drawRef = useCell<(() => void) | null>(null)
  const settle = () => tickRef.current?.(frameTime())

  const refresh = () => {
    drawRef.current?.()
    render(Number.increment)
  }

  const clocks = { transaction, worker }

  const visiblePhase = (clock: PlaybackClock, fallback: number) =>
    Boolean.match(environment.ready, { onTrue: () => clock.phase, onFalse: () => fallback })

  const txPhase = visiblePhase(transaction, 3)
  const workerPhase = visiblePhase(worker, 4)
  const eligible = txPhase === 3 && outcome === "commit"

  const txPlaying =
    environment.ready && !environment.reduced && environment.transactionVisible && transaction.isPlaying()

  const workerPlaying =
    environment.ready && !environment.reduced && environment.workerVisible && worker.isPlaying() && eligible

  MutableRef.set(drawRef, () => {
    Option.match(scenes(root.current), {
      onNone: () => undefined,
      onSome: ({ main, tx, execution }) => {
        const currentTx = visiblePhase(transaction, 3)
        const currentWorker = visiblePhase(worker, 4)
        const committed = currentTx === 3 && outcome === "commit"
        main.setAttribute("data-outcome", outcome)

        main.setAttribute(
          "data-result",
          Boolean.match(currentTx < 3, {
            onTrue: () => "pending",
            onFalse: () => Boolean.match(committed, { onTrue: () => "saved", onFalse: () => "rolled-back" })
          })
        )

        tx.setAttribute("data-phase", String(currentTx))
        execution.setAttribute("data-phase", String(currentWorker))
        tx.setAttribute("data-focused", String(environment.ready && transaction.focused))
        execution.setAttribute("data-focused", String(environment.ready && committed && worker.focused))
        tx.setAttribute("data-playing", String(txPlaying && transaction.isPlaying()))
        execution.setAttribute("data-playing", String(workerPlaying && worker.isPlaying() && committed))

        Arr.forEach(
          [
            [tx, transaction],
            [execution, worker]
          ] as const,
          ([scene, clock]) => {
            scene.setAttribute("data-remaining-ms", String(clock.remaining))
            scene.setAttribute("data-elapsed-ms", String(clock.elapsed))

            scene.querySelectorAll<HTMLElement>("[data-stage]").forEach((button) => {
              const active = button.dataset["stage"] === String(clock.phase)

              button
                .querySelector<HTMLElement>(".stage-progress")
                ?.style.setProperty(
                  "transform",
                  `scaleX(${Boolean.match(active, { onTrue: () => clock.ratio, onFalse: () => 0 })})`
                )
            })
          }
        )

        operations.current.forEach((operation, line) => {
          const allowed = operation.kind === "transaction" || committed
          const clock = clocks[operation.kind]
          line.setAttribute("data-active", String(operation.active.includes(clock.phase)))
          line.setAttribute("aria-disabled", String(!allowed))

          when(line.getAttribute("role") === "button", () =>
            line.setAttribute("tabindex", Boolean.match(allowed, { onTrue: () => "0", onFalse: () => "-1" }))
          )
        })

        when(worker.phase === 1, () =>
          Option.match(Option.fromNullishOr(animation.current), {
            onNone: () => undefined,
            onSome: (moving) => position(moving, worker.elapsed)
          })
        )
      }
    })
  })

  useEffect(() => {
    return Option.match(
      Option.flatMap(scenes(root.current), (scene) =>
        Option.all({
          scene: Option.some(scene),
          txPortal: Option.fromNullishOr(scene.main.querySelector<HTMLElement>("#transaction-stages")),
          workerPortal: Option.fromNullishOr(scene.main.querySelector<HTMLElement>("#worker-controls"))
        })
      ),
      {
        onNone: () => undefined,
        onSome: ({ scene: { main, tx, execution }, txPortal, workerPortal }) => {
          const motion = matchMedia("(prefers-reduced-motion: reduce)")
          const visible = new Set<Element>()

          const update = () => {
            settle()

            const next = {
              ready: true,
              reduced: motion.matches,
              transactionVisible: tx.isConnected && visible.has(tx) && !document.hidden,
              workerVisible: execution.isConnected && visible.has(execution) && !document.hidden
            }

            setEnvironment((previous) =>
              Boolean.match(
                previous.ready === next.ready &&
                  previous.reduced === next.reduced &&
                  previous.transactionVisible === next.transactionVisible &&
                  previous.workerVisible === next.workerVisible,
                { onTrue: () => previous, onFalse: () => next }
              )
            )
          }

          when(motion.matches, () => {
            transaction.finish()
            worker.finish()
          })

          const observer = new IntersectionObserver((entries) => {
            Arr.forEach(entries, (entry) =>
              Boolean.match(entry.isIntersecting, {
                onTrue: () => visible.add(entry.target),
                onFalse: () => visible.delete(entry.target)
              })
            )

            update()
          })

          observer.observe(tx)
          observer.observe(execution)
          const connection = new MutationObserver(update)
          connection.observe(document.body, { childList: true, subtree: true })

          const changed = () => {
            settle()
            animation.current?.cancel()
            transaction.finish()

            Boolean.match(motion.matches, { onTrue: () => worker.finish(), onFalse: () => worker.reset() })

            update()
            refresh()
          }

          Arr.forEach(codeOperations, (operation) => {
            const lines = main.querySelectorAll<HTMLElement>(`${operation.selector} .line`)

            Arr.forEach(Arr.range(operation.first, operation.last), (index) => {
              const line = required(lines[index - 1], `${operation.selector} line ${index}`)

              operations.current.set(line, operation)
              line.setAttribute("data-code-seek", String(operation.phase))

              when(index === operation.first, () => {
                line.setAttribute("role", "button")
                line.setAttribute("aria-label", `Inspect: ${operation.label}`)
                line.setAttribute("tabindex", "0")
              })
            })
          })

          const codeSeek = (event: MouseEvent | KeyboardEvent) => {
            const target = Option.flatMap(
              Option.filter(
                Option.fromNullishOr(event.target),
                (node): node is Element => node instanceof Element
              ),
              (node) => Option.fromNullishOr(node.closest<HTMLElement>("[data-code-seek]"))
            )

            const selected = Option.flatMap(target, (line) =>
              Option.map(Option.fromNullishOr(operations.current.get(line)), (operation) => ({
                line,
                operation
              }))
            )

            Option.match(selected, {
              onNone: () => undefined,
              onSome: ({ line, operation }) => {
                const keyboard = Option.liftPredicate(event, (e) => e instanceof KeyboardEvent)

                const allowed = Option.match(keyboard, {
                  onSome: ({ key }) =>
                    line.getAttribute("role") === "button" && (key === "Enter" || key === " "),
                  onNone: () => document.getSelection()?.isCollapsed === true
                })

                when(allowed, () => {
                  when(Option.isSome(keyboard), () => event.preventDefault())
                  seekRef.current?.(operation.kind, operation.phase)
                })
              }
            })
          }

          main.addEventListener("click", codeSeek)
          main.addEventListener("keydown", codeSeek)
          motion.addEventListener("change", changed)
          document.addEventListener("visibilitychange", update)
          setPortals({ transaction: txPortal, worker: workerPortal })
          update()

          return () => {
            observer.disconnect()
            connection.disconnect()
            main.removeEventListener("click", codeSeek)
            main.removeEventListener("keydown", codeSeek)
            motion.removeEventListener("change", changed)
            document.removeEventListener("visibilitychange", update)
            animation.current?.cancel()

            operations.current.forEach((_, line) => {
              Arr.forEach(
                ["role", "tabindex", "aria-label", "aria-disabled", "data-code-seek", "data-active"],
                (name) => {
                  line.removeAttribute(name)
                }
              )
            })

            operations.current.clear()
            main.setAttribute("data-result", "saved")
            main.setAttribute("data-outcome", "commit")
            tx.setAttribute("data-phase", "3")
            execution.setAttribute("data-phase", "4")

            Arr.forEach([tx, execution], (scene) => {
              scene.setAttribute("data-focused", "false")
              scene.setAttribute("data-playing", "false")
            })
          }
        }
      }
    )
  }, [transaction, worker])

  useLayoutEffect(() => {
    drawRef.current?.()
  })

  // Only one requestAnimationFrame runs. Pausing captures the last partial frame;
  // resuming starts a fresh timestamp without resetting either elapsed value.
  useEffect(() => {
    return when(txPlaying || workerPlaying, () => {
      const last = MutableRef.make(frameTime())
      const frame = MutableRef.make(0)

      const tick = (now: number) => {
        const delta = Math.max(0, now - MutableRef.getAndSet(last, now))

        const txChanged = txPlaying && transaction.advance(delta)

        const workerChanged =
          workerPlaying &&
          transaction.terminal &&
          selectedOutcome.current === "commit" &&
          worker.advance(delta)

        drawRef.current?.()

        when(txChanged || workerChanged, () => render(Number.increment))
      }

      const next = (now: number) => {
        tick(now)
        MutableRef.set(frame, requestAnimationFrame(next))
      }

      MutableRef.set(tickRef, tick)
      MutableRef.set(frame, requestAnimationFrame(next))

      return () => {
        cancelAnimationFrame(frame.current)

        when(tickRef.current === tick, () => MutableRef.set(tickRef, null))
      }
    })
  }, [txPlaying, workerPlaying, transaction, worker, transaction.run, worker.run])

  // This Web Animation NEVER plays on its own. The shared stage clock seeks its
  // currentTime, so pause/hidden/reflow cannot diverge from the countdown.
  useLayoutEffect(() => {
    return when(eligible && workerPhase === 1, () => {
      const scene = root.current?.closest("main")?.querySelector("#handler")
      const find = (selector: string) => Option.fromNullishOr(scene?.querySelector<HTMLElement>(selector))

      return Option.match(
        Option.all({
          flow: find(".worker-flow"),
          source: find(".stored-job"),
          target: find(".received-job"),
          row: find(".travel-row")
        }),
        {
          onNone: () => undefined,
          onSome: ({ flow, source, target, row }) => {
            const frames = () => {
              const origin = flow.getBoundingClientRect()
              const from = source.getBoundingClientRect()
              const to = target.getBoundingClientRect()
              row.style.setProperty("width", `${from.width}px`)

              return [
                {
                  transform: `translate(${from.left - origin.left}px, ${from.top - origin.top}px)`
                },
                { transform: `translate(${to.left - origin.left}px, ${to.top - origin.top}px)` }
              ]
            }

            const moving = row.animate(frames(), {
              duration: workerStages[1].duration,
              easing: "ease-in-out",
              fill: "both"
            })

            moving.pause()
            position(moving, worker.elapsed)
            MutableRef.set(animation, moving)

            const reflow = new ResizeObserver(() => {
              Option.match(
                Option.filter(
                  Option.fromNullishOr(moving.effect),
                  (effect): effect is KeyframeEffect => effect instanceof KeyframeEffect
                ),
                { onNone: () => undefined, onSome: (effect) => effect.setKeyframes(frames()) }
              )
            })

            reflow.observe(flow)

            return () => {
              reflow.disconnect()
              moving.cancel()

              when(animation.current === moving, () => MutableRef.set(animation, null))
            }
          }
        }
      )
    })
  }, [eligible, workerPhase, worker.run, worker])

  const enabled = (kind: SceneKind) =>
    kind === "transaction" || (transaction.terminal && selectedOutcome.current === "commit")

  const seek = (kind: SceneKind, phase: number) => {
    when(enabled(kind), () => {
      settle()
      animation.current?.cancel()

      Boolean.match(kind === "transaction", {
        onTrue: () => {
          transaction.seek(phase)
          worker.reset(true)
        },
        onFalse: () => {
          worker.seek(phase)
        }
      })

      refresh()
    })
  }

  MutableRef.set(seekRef, seek)

  const select = (selected: Outcome) => {
    when(selected !== outcome, () => {
      settle()
      animation.current?.cancel()
      MutableRef.set(selectedOutcome, selected)
      setOutcome(selected)
      transaction.reset()
      worker.reset()

      when(environment.reduced, () => {
        transaction.finish()
        worker.finish()
      })

      refresh()
    })
  }

  const toggle = (kind: SceneKind) => {
    when(enabled(kind), () => {
      const clock = clocks[kind]
      const replay = clock.terminal
      settle()

      Boolean.match(replay, {
        onTrue: () => {
          animation.current?.cancel()
          clock.reset()

          when(kind === "transaction", () => worker.reset())
        },
        onFalse: () =>
          Boolean.match(clock.paused, { onTrue: () => clock.resume(), onFalse: () => clock.pause() })
      })

      refresh()
    })
  }

  const playButton = (kind: SceneKind) => {
    const clock = clocks[kind]

    const { label, icon } = Boolean.match(clock.terminal, {
      onTrue: () => ({ label: "Replay", icon: "↻" }),
      onFalse: () =>
        Boolean.match(clock.paused, {
          onTrue: () => ({ label: "Play", icon: "▷" }),
          onFalse: () => ({ label: "Pause", icon: "Ⅱ" })
        })
    })

    return createElement(
      "button",
      {
        className: `playback ${kind}-playback`,
        type: "button",
        hidden: !environment.ready || environment.reduced || (kind === "worker" && !eligible),
        "data-playing": { transaction: txPlaying, worker: workerPlaying }[kind],
        "aria-label": `${label} ${{ transaction: outcome, worker: "worker" }[kind]} animation`,
        onClick: () => toggle(kind)
      },
      label,
      createElement("span", { "aria-hidden": true }, icon)
    )
  }

  const strip = (kind: SceneKind) => {
    const clock = clocks[kind]
    const disabled = kind === "worker" && !eligible

    const stageLabel = (terminal: boolean, label: string) =>
      Boolean.match(kind === "transaction" && terminal && outcome === "rollback", {
        onTrue: () => "Rollback",
        onFalse: () => label
      })

    const status = Boolean.match(clock.paused, {
      onTrue: () => ", paused",
      onFalse: () => Boolean.match(clock.terminal, { onTrue: () => ", finished", onFalse: () => "" })
    })

    return createElement(
      "div",
      {
        className: "stage-strip",
        role: "group",
        "aria-label": `${{ transaction: "Transaction", worker: "Worker" }[kind]} stages`
      },
      ...Arr.map(clock.stages, (stage, phase) => {
        const label = stageLabel(phase === 3, stage.label)

        return createElement(
          "button",
          {
            key: phase,
            className: "stage-button",
            type: "button",
            "data-stage": phase,
            "aria-label": `Inspect ${kind}: ${label}`,
            "aria-current": when(phase === clock.phase && !disabled, () => "step" as const),
            disabled,
            onClick: () => seek(kind, phase)
          },
          label,
          createElement(
            "span",
            {
              className: "stage-track",
              "aria-hidden": true,
              hidden: environment.reduced || phase !== clock.phase || stage.duration === 0 || disabled
            },
            createElement("span", { className: "stage-progress" })
          )
        )
      }),
      createElement(
        "span",
        { className: "visually-hidden", "aria-live": "polite", "aria-atomic": true },
        Boolean.match(disabled, {
          onTrue: () => "Waiting for a committed job",
          onFalse: () => `${stageLabel(clock.terminal, clock.stage.label)}${status}`
        })
      )
    )
  }

  const readyPortals = Option.filter(Option.fromNullishOr(portals), () => environment.ready)

  return createElement(
    "div",
    { ref: root, className: "playback-host", "data-playing": txPlaying },
    createElement(
      "fieldset",
      { className: "outcome-selector", hidden: !environment.ready },
      createElement("legend", { className: "visually-hidden" }, "Transaction outcome"),
      ...Arr.map(["commit", "rollback"] as const, (value) =>
        createElement(
          "label",
          { key: value },
          createElement("input", {
            type: "radio",
            name: "transaction-outcome",
            value,
            checked: outcome === value,
            onChange: () => select(value)
          }),
          { commit: "Commit", rollback: "Rollback" }[value]
        )
      )
    ),
    playButton("transaction"),
    Option.match(readyPortals, {
      onNone: () => null,
      onSome: (hosts) => createPortal(strip("transaction"), hosts.transaction)
    }),
    Option.match(readyPortals, {
      onNone: () => null,
      onSome: (hosts) =>
        createPortal(
          createElement("div", { className: "stage-controls" }, strip("worker"), playButton("worker")),
          hosts.worker
        )
    })
  )
}
