import type { Page } from "@playwright/test"

// The fixture serves the pinned axe-core script on its own origin.
declare const axe: typeof import("axe-core")

export const auditAccessibility = async (page: Page) => {
  await page.addScriptTag({ url: "/axe.js" })

  return page.evaluate(async () => {
    const result = await axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa"] }
    })

    return result.violations.map((finding) => ({
      id: finding.id,
      targets: finding.nodes.map((node) => node.target)
    }))
  })
}
