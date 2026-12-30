import { it } from "@effect/vitest"
import * as Array from "effect/Array"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { createElement, type ReactElement } from "react"
import { assert, expect, vi } from "vitest"
import { page, userEvent } from "vitest/browser"
import { Button, Icon, Field, type IconName } from "../../../playground/src/ui/Primitives.tsx"
import { mount } from "./BrowserMount.tsx"

const field = (label: string, control: ReactElement<{ id?: string }>) => (
  <Field label={label} key={label}>
    {control}
  </Field>
)

const associations = (container: HTMLElement) => {
  const labels = Array.map([...container.querySelectorAll("label")], (label) => label.htmlFor)

  const controls = Array.map(
    [...container.querySelectorAll("input, select, textarea")],
    (control) => control.id
  )

  expect(labels).toEqual(controls)
  expect(Array.every(controls, (id) => id.length > 0)).toBe(true)
  expect(new Set(controls).size).toBe(controls.length)

  return controls
}

it.live("Field associates generated native and custom controls with unique labels", () =>
  Effect.gen(function* () {
    const CustomControl = (props: { readonly id?: string }) => <input id={props.id} />

    const mounted = yield* mount(
      <form>
        {field("Search", <input defaultValue="kept" />)}
        {field(
          "State",
          <select>
            <option>All</option>
          </select>
        )}
        {field("Notes", <textarea id="" defaultValue="notes" />)}
        {field("Custom", createElement(CustomControl))}
      </form>
    )

    expect(associations(mounted.container)).toHaveLength(4)
    expect(mounted.container.querySelector("input")?.value).toBe("kept")
    expect(mounted.container.querySelector("textarea")?.value).toBe("notes")
  })
)

it.live("Field preserves explicit id and native checkbox props", () =>
  Effect.gen(function* () {
    const mounted = yield* mount(
      field(
        "Only due",
        <input
          id="due-jobs"
          type="checkbox"
          defaultChecked
          disabled
          className="caller-control"
          style={{ color: "red" }}
        />
      )
    )

    expect(associations(mounted.container)).toEqual(["due-jobs"])
    const input = mounted.container.querySelector("input")
    assert(input)
    expect(input.type).toBe("checkbox")
    expect(input.checked).toBe(true)
    expect(input.disabled).toBe(true)
    expect(input.classList.contains("caller-control")).toBe(true)
    expect(input.style.color).toBe("red")
  })
)

it.live("decorative icon preserves the button's accessible name and keyboard activation", () =>
  Effect.gen(function* () {
    const clicks = vi.fn()

    const mounted = yield* mount(
      <Button onClick={clicks}>
        <Icon name="refresh" />
        Refresh reads
      </Button>
    )

    const button = page.getByRole("button", { name: "Refresh reads", exact: true })
    yield* Effect.promise(() => expect.element(button).toBeVisible())
    const svg = mounted.container.querySelector("svg")
    assert(svg)
    expect(svg.getAttribute("aria-hidden")).toBe("true")
    expect(svg.getAttribute("focusable")).toBe("false")
    yield* Effect.promise(() => button.click())
    expect(clicks).toHaveBeenCalledTimes(1)
    const native = mounted.container.querySelector("button")
    assert(native)
    native.focus()
    yield* Effect.promise(() => userEvent.keyboard("{Enter}"))
    expect(clicks).toHaveBeenCalledTimes(2)
  })
)

const iconCases = [
  ["grid", "layout-grid"],
  ["jobs", "briefcase-business"],
  ["activity", "activity"],
  ["layers", "layers"],
  ["settings", "settings"],
  ["chevron", "chevron-right"],
  ["down", "chevron-down"],
  ["search", "search"],
  ["refresh", "refresh-cw"],
  ["plus", "plus"],
  ["check", "check"],
  ["clock", "clock"],
  ["alert", "triangle-alert"],
  ["arrow", "arrow-right"],
  ["back", "arrow-left"],
  ["olderFirst", "arrow-down"],
  ["copy", "copy"],
  ["json", "braces"],
  ["related", "git-fork"],
  ["history", "history"],
  ["redrive", "rotate-ccw"],
  ["edit", "square-pen"],
  ["resolved", "circle-check"],
  ["open", "circle-dashed"],
  ["stop", "circle-slash"],
  ["repair", "wrench"],
  ["locked", "lock-keyhole"],
  ["unlocked", "lock-keyhole-open"],
  ["book", "book-open"],
  ["shield", "shield-check"],
  ["close", "x"],
  ["filter", "list-filter"],
  ["code", "code"],
  ["mail", "mail"],
  ["image", "image"],
  ["webhook", "webhook"],
  ["upload", "upload"],
  ["terminal", "terminal"],
  ["globe", "globe"]
] as const satisfies ReadonlyArray<readonly [IconName, string]>

it.live("all public icon names render named Lucide graphics with decorative semantics and sizing", () =>
  Effect.gen(function* () {
    const mounted = yield* mount(
      <div>
        {Array.map(iconCases, ([name]) => (
          <Icon key={name} name={name} />
        ))}
        <Icon name="refresh" size={32} />
      </div>
    )

    const graphics = Array.fromIterable(mounted.container.querySelectorAll("svg"))
    expect(graphics).toHaveLength(iconCases.length + 1)

    Array.forEach(iconCases, ([, lucide], index) => {
      const svg = graphics[index]
      assert(svg)
      expect(svg.classList.contains(`lucide-${lucide}`)).toBe(true)
      expect(svg.getAttribute("width")).toBe("18")
      expect(svg.getAttribute("height")).toBe("18")
      expect(svg.getAttribute("stroke-width")).toBe("1.5")
      expect(svg.getAttribute("aria-hidden")).toBe("true")
      expect(svg.getAttribute("focusable")).toBe("false")
      expect(svg.children.length).toBeGreaterThan(0)
    })

    const last = Option.getOrUndefined(Array.last(graphics))
    expect(last?.getAttribute("width")).toBe("32")
    expect(last?.getAttribute("height")).toBe("32")
  })
)
