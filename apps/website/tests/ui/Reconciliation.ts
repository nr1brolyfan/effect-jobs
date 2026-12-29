import { expect } from "@playwright/test"
import { withPreview } from "./Preview.ts"

await withPreview(async (page, origin) => {
  let writes = 0
  let input: string | null = null

  await page.route("**/api/jobs/operator", async (route) => {
    writes++
    input = route.request().postData()
    await route.fetch()
    await route.abort()
  })

  await page.goto(`${origin}/jobs`)
  await page.getByRole("button", { name: /orders.export/ }).click()
  await page.getByRole("button", { name: "Pause" }).click()
  await page.getByRole("button", { name: "Confirm" }).click()
  await expect(page.getByRole("status")).toContainText("Outcome unknown")
  await page.reload()
  await expect(page.getByRole("button", { name: "Launch scenario" })).toBeDisabled()
  const lookup = page.waitForRequest("**/api/jobs/receipt")
  await page.getByRole("button", { name: "Check receipt" }).click()
  expect((await lookup).postData()).toEqual(input)
  await expect(page.getByRole("status")).toContainText("Pause: Applied")
  await expect(page.getByRole("button", { name: "Resume" })).toBeVisible()
  expect(writes).toBe(1)
})
