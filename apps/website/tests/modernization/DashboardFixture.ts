import { copyFile, readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import * as Fixture from "./FixtureServer.ts"
import { guideAssets } from "./Guide.ts"

export const buildDashboard = async (directory: string) => {
  const fixture = await Fixture.buildFixture("apps/playground/tests/fixtures/FixtureEntry.ts")
  const live = await Fixture.buildFixture("apps/website/tests/ui/BrowserEntry.ts")

  await Promise.all([
    writeFile(resolve(directory, "FixtureEntry.js"), fixture.script),
    writeFile(resolve(directory, "BrowserEntry.js"), live.script),
    writeFile(resolve(directory, "Jobs.css"), Buffer.concat([fixture.css, live.css]))
  ])
}

export const serveDashboard = async (directory: string, axe?: Buffer) => {
  const shared = process.env.DASHBOARD_FIXTURES_DIRECTORY

  if (shared === undefined) {
    await buildDashboard(directory)
  } else {
    for (const file of ["FixtureEntry.js", "BrowserEntry.js", "Jobs.css"]) {
      await copyFile(resolve(shared, file), resolve(directory, file))
    }
  }

  const css = await readFile(resolve(directory, "Jobs.css"))
  const html = await readFile("apps/playground/tests/fixtures/Fixture.html", "utf8")
  const assets = guideAssets()

  const scripts = {
    "/FixtureEntry.js": await readFile(resolve(directory, "FixtureEntry.js")),
    "/BrowserEntry.js": await readFile(resolve(directory, "BrowserEntry.js"))
  }

  const server = await Fixture.serve(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost")
    const path = url.pathname

    if (path === "/axe.js" && axe) {
      res.setHeader("content-type", "text/javascript")
      res.end(axe)
    } else if (path === "/Jobs.css") {
      res.setHeader("content-type", "text/css")
      res.end(css)
    } else if (path === "/FixtureEntry.js" || path === "/BrowserEntry.js") {
      res.setHeader("content-type", "text/javascript")
      res.end(scripts[path])
    } else if (
      path === "/docs" ||
      path.startsWith("/docs/") ||
      path.startsWith("/_astro/") ||
      path.startsWith("/_assets/")
    ) {
      const asset = assets(new Request(url))
      res.writeHead(asset.status, Object.fromEntries(asset.headers))
      res.end(Buffer.from(await asset.arrayBuffer()))
    } else if (["/jobs", "/demo", "/commands", "/fixture", "/poll"].includes(path)) {
      res.setHeader("content-type", "text/html")
      res.end(url.searchParams.has("fixture") ? html : html.replace("/FixtureEntry.js", "/BrowserEntry.js"))
    } else {
      res.writeHead(404)
      res.end()
    }
  })

  return { ...server, css, scripts, html, assets }
}
