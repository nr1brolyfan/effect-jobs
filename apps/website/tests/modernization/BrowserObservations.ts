import type { Page } from "@playwright/test"

export const observeRefresh = async (page: Page) => {
  await page.getByLabel("Rows per page", { exact: true }).focus()

  const probe = await page.evaluateHandle(() => {
    const focus = document.activeElement
    const scroll = scrollY
    const app = document.querySelector(".jobs-app")!

    const nodes = [
      app,
      document.querySelector(".jobs-table"),
      document.querySelector("svg[data-distribution]")
    ]

    const snapshot = () => {
      const controls = Array.from(
        document.querySelectorAll<HTMLButtonElement | HTMLSelectElement>(
          ".pagination button, .pagination select"
        )
      )

      return {
        text: document.querySelector(".results-count")!.textContent,
        connection: document.querySelector(".connection-status")!.textContent,
        size: document.querySelector<HTMLSelectElement>(".pagination select")!.value,
        busy: document.querySelector("nav[aria-label=Pagination]")!.getAttribute("aria-busy"),
        focus: document.activeElement === focus,
        scroll: scrollY === scroll,
        mounted: nodes.every((node) => node?.isConnected),
        announcements: [...document.querySelectorAll("[role=status]")].map((node) => node.textContent),
        disabled: controls.map((node) => node.disabled),
        controls: controls.map((node) => [
          node.getAttribute("aria-disabled"),
          node.getAttribute("aria-current")
        ])
      }
    }

    const samples = [snapshot()]
    const observer = new MutationObserver(() => samples.push(snapshot()))
    observer.observe(app, { subtree: true, childList: true, attributes: true, characterData: true })

    return { observer, samples }
  })

  return async () => {
    try {
      return await probe.evaluate((state) => {
        state.observer.disconnect()

        return state.samples
      })
    } finally {
      await probe.dispose()
    }
  }
}

declare global {
  interface Window {
    listChurn: Array<string | null>
    observer: MutationObserver
    table: Element | null
    uxNodes: Array<Element | null>
    uxStats: string | null
    uxMutations: Array<string | null>
  }
}
