import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Schema } from "effect"
import * as Disposable from "../../../tests/runtime/Database.ts"
import { DeliverInvoice } from "../src/Domain.js"

const root = resolve(import.meta.dirname, "..")
const service = Disposable.postgres()
const directory = mkdtempSync(join(tmpdir(), "effect-jobs-hyperdrive-"))
const requests = new Map<string, { body: string; count: number }>()
const redirects = new Set<string>()
let forwarded = 0
const decode = Schema.decodeSync(Schema.fromJsonString(DeliverInvoice.input))

const receive = async (request: IncomingMessage, response: ServerResponse) => {
  if (request.url !== "/deliver") {
    forwarded++
    response.writeHead(400).end()

    return
  }

  const key = request.headers["idempotency-key"]
  assert.equal(typeof key, "string")
  assert.ok(key && !Array.isArray(key))
  assert.equal(request.method, "POST")
  let body = ""

  for await (const chunk of request) {
    body += chunk
  }

  const input = decode(body)
  const previous = requests.get(key)

  if (previous) {
    assert.equal(previous.body, body)
  }

  const count = (previous?.count ?? 0) + 1
  requests.set(key, { body, count })

  if (input.invoiceId.startsWith("redirect-")) {
    redirects.add(input.invoiceId)
    response.writeHead(input.invoiceId === "redirect-303" ? 303 : 307, { location: "/forwarded" }).end()

    return
  }

  // The provider accepted the first attempt but the response is inconclusive.
  response.writeHead(input.invoiceId === "invoice-a" && count === 1 ? 503 : 204).end()
}

let failure: unknown

const provider = createServer((request, response) => {
  receive(request, response).catch((cause) => {
    failure = cause
    response.writeHead(500).end()
  })
})

try {
  provider.listen(0, "127.0.0.1")
  await once(provider, "listening")
  const address = provider.address()
  assert.ok(address && typeof address !== "string")
  const home = join(directory, "home")
  mkdirSync(home)
  mkdirSync(join(directory, "tmp"))
  symlinkSync(join(root, "node_modules"), join(directory, "node_modules"))

  for (const file of ["package.json", "alchemy.run.ts", "src", "tests/Qualification.ts"]) {
    cpSync(join(root, file), join(directory, file), { recursive: true })
  }

  const test = spawn(
    "timeout",
    [
      "--kill-after=5s",
      "75s",
      "bun",
      "--no-env-file",
      "node_modules/@alchemy.run/test/bin/alchemy-test.ts",
      "--concurrency",
      "1",
      "--retry",
      "0",
      "tests/Qualification.ts"
    ],
    {
      cwd: directory,
      env: {
        PATH: process.env["PATH"],
        TMPDIR: join(directory, "tmp"),
        HOME: home,
        CI: "true",
        ALCHEMY_TEST_DEV: "true",
        ALCHEMY_TELEMETRY_DISABLED: "1",
        EXAMPLE_DATABASE_URL: service.childUrl(),
        EXAMPLE_PROVIDER_URL: `http://127.0.0.1:${address.port}/deliver`
      },
      stdio: ["ignore", "inherit", "inherit"]
    }
  )

  const code: unknown = (await once(test, "exit"))[0]
  assert.equal(failure, undefined)
  assert.equal(code, 0)
  assert.equal(requests.size, 5)
  assert.equal(forwarded, 0)
  assert.deepEqual(redirects, new Set(["redirect-303", "redirect-307"]))

  const expected = Schema.decodeSync(
    Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String.check(Schema.isUUID(4)), Schema.String])))
  )(readFileSync(join(directory, "expected.json"), "utf8"))

  assert.equal(new Map(expected).size, requests.size)

  for (const [id, invoice] of expected) {
    const request = requests.get(id)
    assert.ok(request)
    const data = decode(request.body)
    assert.equal(data.invoiceId, invoice)
    assert.equal(data.tenantId, invoice === "invoice-b" ? "tenant-b" : "tenant-a")
    assert.equal(request.count, data.invoiceId === "invoice-a" ? 2 : 1)
  }
} finally {
  provider.closeAllConnections()
  provider.close()
  service.close()
  rmSync(directory, { recursive: true, force: true })
}
