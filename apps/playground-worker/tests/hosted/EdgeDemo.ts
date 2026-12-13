import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import * as Jobs from "@effect-jobs/playground-contracts/Jobs"
import { Signal } from "@effect-jobs/playground-contracts/LiveProtocol"
import { SandboxView } from "@effect-jobs/playground-contracts/Sandbox"
import { Schema } from "effect"
import { build } from "esbuild"
import * as Runtime from "miniflare"

const origin = "https://demo.effect-jobs.dev"

const bundle = await build({
  entryPoints: [resolve(import.meta.dirname, "../../edge/Worker.ts")],
  bundle: true,
  format: "esm",
  target: "es2022",
  write: false
})

const directory = await mkdtemp(resolve(tmpdir(), "edge-demo-"))

const start = () =>
  new Runtime.Miniflare({
    ...Runtime.convertV4MiniflareOptions({
      modules: true,
      script: bundle.outputFiles[0]!.text,
      compatibilityDate: "2026-10-01",
      compatibilityFlags: ["nodejs_compat"],
      durableObjects: { DEMO: { className: "Demo", useSQLite: true } },
      outboundService: () => new Response(null, { status: 403 })
    }),
    resourcePersistencePath: directory
  })

let mf = start()
const get = (path: string) => mf.dispatchFetch(origin + path)

const json = async (path: string) => {
  const res = await get(path)
  assert.equal(res.status, 200, path)

  return res.json()
}

const decodePage = Schema.decodeUnknownSync(Jobs.JobPage)
const decodeDetail = Schema.decodeUnknownSync(Jobs.JobDetail)
const decodeProblems = Schema.decodeUnknownSync(Jobs.JobProblemPage)
const decodeView = Schema.decodeUnknownSync(SandboxView)
const decodeSignal = Schema.decodeUnknownSync(Schema.fromJsonString(Signal))

try {
  for (const path of ["/jobs", "/api/jobs", "/api/demo/control", "/Client.modules.json"]) {
    assert.equal((await get(path)).status, 404)
  }

  assert.equal((await mf.dispatchFetch(origin + "/api/demo/scenarios", { method: "POST" })).status, 404)

  assert.equal(
    (
      await mf.dispatchFetch(origin + "/api/demo/changes", {
        headers: { Upgrade: "websocket", Origin: "https://other.invalid" }
      })
    ).status,
    400
  )

  for (let i = 0; i < 30 && !(await get("/api/demo")).ok; i++) {
    await delay(500)
  }

  const view = decodeView(await json("/api/demo"))
  assert(Object.values(view.capabilities).every((value) => !value))
  const q = `sandboxId=${view.ref.sandboxId}&generation=${view.ref.generation}`
  const path = `/api/demo/jobs?${q}`
  const first = decodePage(await json(path + "&limit=1"))

  assert(
    first.nextCursor &&
      first.stats.total >= 31 &&
      first.stats.Dead &&
      first.stats.Isolated &&
      first.stats.RetryScheduled
  )

  assert.equal(first.attentionStats.Resolved, 1)
  const dead = decodePage(await json(path + "&state=Dead&limit=1"))

  assert.equal(
    dead.failureCounts?.reduce((sum, item) => sum + item.count, 0),
    dead.filteredTotal
  )

  assert.equal(dead.stats.total, first.stats.total)
  assert.equal(decodePage(await json(path + "&order=ORD-11038")).filteredTotal, 2)
  const observed = dead.items[0]!

  assert.equal(
    decodePage(await json(path + `&search=${observed.jobId}&updatedBefore=${observed.updatedAt}`))
      .filteredTotal,
    0
  )

  assert.equal(
    decodePage(await json(path + `&search=${observed.jobId}&updatedFrom=${observed.updatedAt}`))
      .filteredTotal,
    1
  )

  assert.equal((await get(path.replace("generation=1", "generation=2"))).status, 409)
  assert.equal((await get(path + "&generation=1")).status, 400)
  assert.equal((await get(path + "&search=test&cursor=" + first.nextCursor)).status, 400)
  const problems = decodeProblems(await json(`/api/demo/jobs/problems?${q}&resolution=Resolved`))
  const root = problems.items[0]!.problem
  const detail = async (id: string) => decodeDetail(await json(`/api/demo/jobs/detail?${q}&jobId=${id}`))
  const replacement = await detail(root.resolution!.successorJobId!)
  assert.equal(replacement.lineage?.sourceJobId, root.rootJobId)
  assert.equal(replacement.job.state, "Completed")
  const exports = decodePage(await json(path + "&name=playground.synthetic-document-export&state=Completed"))
  const encrypted = await detail(exports.items[0]!.jobId)
  assert(encrypted.payload._tag === "Available" && encrypted.payload.encryption === "SyntheticDocumentV1")

  for (const search of [
    encrypted.job.jobId,
    encrypted.relations.syntheticActor,
    encrypted.relations.syntheticOrderId
  ]) {
    assert(
      decodePage(await json(path + "&search=" + search)).items.some(
        (item) => item.jobId === encrypted.job.jobId
      )
    )
  }

  await mf.dispose()
  mf = start()
  assert.equal((await detail(encrypted.job.jobId)).job.state, "Completed")
  const next = decodePage(await json(path + "&cursor=" + first.nextCursor))
  assert(next.items.every((item) => item.jobId > first.items[0]!.jobId))

  const socket = (
    await mf.dispatchFetch(origin + "/api/demo/changes", {
      headers: { Upgrade: "websocket", Origin: origin }
    })
  ).webSocket

  assert(socket)

  const updated = new Promise<void>((done, reject) => {
    const timer = setTimeout(() => reject(new Error("No live update")), 15000)

    socket.addEventListener("message", (event) => {
      const signal = decodeSignal(event.data)
      socket.send(JSON.stringify({ kind: "ack", sequence: signal.sequence }))

      if (signal.kind === "invalidate") {
        clearTimeout(timer)
        done()
      }
    })
  })

  socket.accept()
  await updated
  socket.close()

  console.log(
    "PASS: workerd SQLite seed, repair, encrypted payload, scoped reads, cursor restart, live updates and private denial"
  )
} finally {
  await mf.dispose()
  await rm(directory, { recursive: true, force: true })
}
