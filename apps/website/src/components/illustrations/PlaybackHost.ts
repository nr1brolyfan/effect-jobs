import * as Bool from "effect/Boolean"
import * as MutableRef from "effect/MutableRef"
import * as Option from "effect/Option"

// Browser lifecycle FFI only. React/Atom owns playback, selection and rendering.
// Native disconnection also covers owners moving an island without unmounting React.
export const registerPlaybackHost = (name: string) => {
  Bool.match(typeof customElements !== "undefined" && !customElements.get(name), {
    onFalse: () => undefined,
    onTrue: () =>
      customElements.define(
        name,
        class extends HTMLElement {
          private readonly owner = MutableRef.make<HTMLElement | null>(null)
          connectedCallback() {
            // React delegates events to its Astro island container. Restore that owner
            // if external DOM code detaches and reinserts only the inner host.
            const owner = MutableRef.updateAndGet(this.owner, (current) => current ?? this.parentElement)

            Option.match(
              Option.filter(
                Option.fromNullishOr(owner),
                (element) => element.isConnected && this.parentElement !== element
              ),
              {
                onSome: (element) => element.append(this),
                onNone: () => {
                  this.dispatchEvent(new Event("playback-connect"))
                }
              }
            )
          }
          disconnectedCallback() {
            this.dispatchEvent(new Event("playback-disconnect"))
          }
        }
      )
  })
}
