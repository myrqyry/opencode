import { expect, test } from "bun:test"
import { chmod, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Layer, Option } from "effect"
import { HttpRouter, HttpServerRequest } from "effect/unstable/http"
import { ServerAuth } from "../../src/server/auth"
import { antigravityRoute } from "../../src/server/routes/instance/httpapi/antigravity"
import { authorizationRouterMiddleware } from "../../src/server/routes/instance/httpapi/middleware/authorization"

test("ACP browser route gates access, retains a conversation, denies tools, and closes it", async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-anticipate-"))
  const executable = join(root, "agy")
  await Bun.write(
    executable,
    `#!${process.execPath}
const send = (value) => console.log(JSON.stringify({ jsonrpc: "2.0", ...value }))
let turns = 0
let pending
let model = "fixture-default"
const config = () => [{ id: "model", category: "model", type: "select", name: "Model", currentValue: model,
  options: [{ value: "fixture-default", name: "Default" }, { value: "fixture-alt", name: "Alternate" }]
}]
for await (const line of console) {
  const request = JSON.parse(line)
  const id = request.id
  const params = request.params
  if (request.method === "initialize") {
    if (!process.argv.includes("--sandbox") || !process.argv.includes("--gemini-dir")) process.exit(1)
    if (process.env.OPENROUTER_API_KEY) process.exit(1)
    send({ id, result: { protocolVersion: 1 } })
  }
  if (request.method === "session/new") send({ id, result: { sessionId: "agent-test-session", configOptions: config() } })
  if (request.method === "session/set_config_option") {
    if (params.sessionId !== "agent-test-session" || params.configId !== "model" || params.value !== "fixture-alt") process.exit(1)
    model = params.value
    send({ id, result: { configOptions: config() } })
  }
  if (request.method === "session/prompt") {
    if (params.sessionId !== "agent-test-session") process.exit(1)
    pending = id
    send({ id: 999, method: "session/request_permission", params: {
      sessionId: params.sessionId, options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }],
      toolCall: { toolCallId: "fixture-tool", title: "Fixture permission" },
    } })
  }
  if (id === 999) {
    if (request.result?.outcome?.outcome !== "cancelled") process.exit(1)
    send({ method: "session/update", params: { sessionId: "agent-test-session", update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Turn " + ++turns + " " + model }
    } } })
    send({ id: pending, result: { stopReason: "end_turn" } })
  }
}
`,
  )
  await chmod(executable, 0o700)
  const auth = ServerAuth.Config.configLayer({ password: Option.some("test-password"), username: "opencode" })
  const router = HttpRouter.toWebHandler(
    antigravityRoute({ binary: executable, profile: root }).pipe(
      Layer.provide([authorizationRouterMiddleware.layer.pipe(Layer.provide(auth)), auth]),
    ),
    { disableLogger: true },
  )
  const post = async (body: Record<string, string>, site = "same-origin") => {
    const text = JSON.stringify(body)
    const response = await router.handler(
      new Request("http://localhost/internal/antigravity", {
        method: "POST",
        headers: {
          authorization: "Basic " + Buffer.from("opencode:test-password").toString("base64"),
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(text)),
          "sec-fetch-site": site,
        },
        body: text,
      }),
    )
    return { status: response.status, data: await response.json() }
  }
  try {
    expect((await router.handler(new Request("http://localhost/internal/antigravity"))).status).toBe(401)
    const open = { action: "open", directory: root }
    expect((await post(open, "cross-site")).status).toBe(403)
    expect((await post({ ...open, directory: "relative" })).status).toBe(400)
    const session = await post(open)
    expect(session.status).toBe(200)
    const token = session.data.token
    expect(typeof token).toBe("string")
    const choices = [
      { id: "fixture-default", name: "Default" },
      { id: "fixture-alt", name: "Alternate" },
    ]
    expect(session.data.models).toEqual({ current: "fixture-default", choices })
    expect((await post({ action: "model", token, model: "not-advertised" })).status).toBe(400)
    const selected = { current: "fixture-alt", choices }
    expect(await post({ action: "model", token, model: "fixture-alt" })).toEqual({
      status: 200,
      data: { models: selected },
    })
    expect((await post(open)).status).toBe(409)
    expect((await post({ action: "prompt", token: "not-this-dialog", text: "hello" })).status).toBe(404)
    expect(await post({ action: "prompt", token, text: "first" })).toEqual({
      status: 200,
      data: { text: "Turn 1 fixture-alt", stopped: "end_turn", models: selected },
    })
    expect(await post({ action: "prompt", token, text: "next" })).toEqual({
      status: 200,
      data: { text: "Turn 2 fixture-alt", stopped: "end_turn", models: selected },
    })
    expect((await post({ action: "close", token })).status).toBe(200)
    expect((await post({ action: "prompt", token, text: "closed" })).status).toBe(404)
  } finally {
    await router.dispose()
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)

test("passwordless ACP requires a local socket peer, canonical Host, and matching browser Origin", async () => {
  const auth = ServerAuth.Config.configLayer({ password: Option.none(), username: "opencode" })
  const config = { binary: process.execPath, profile: tmpdir() }
  const passwordless = (loopbackPort?: number, remoteAddress?: string) => {
    const peer = HttpRouter.middleware(
      (effect) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          return yield* effect.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              request.modify({ remoteAddress: Option.fromNullishOr(remoteAddress) }),
            ),
          )
        }),
      { global: true },
    )
    return HttpRouter.toWebHandler(antigravityRoute({ ...config, loopbackPort }).pipe(Layer.provide([auth, peer])), {
      disableLogger: true,
    })
  }
  const untrusted = passwordless(undefined, "127.0.0.1")
  const remote = passwordless(4198, "192.168.1.12")
  const local = passwordless(4198, "127.0.0.1")
  const address = "http://127.0.0.1:4198/internal/antigravity"
  const post = (host: string, origin: string, site = "same-origin", extra = {}) =>
    new Request(address, {
      method: "POST",
      body: "{}",
      headers: {
        host,
        origin,
        "content-type": "application/json",
        "content-length": "2",
        "sec-fetch-site": site,
        ...extra,
      },
    })
  try {
    const request = (host: string) => new Request(address, { headers: { host } })
    expect((await untrusted.handler(request("127.0.0.1:4198"))).status).toBe(404)
    expect((await remote.handler(request("127.0.0.1:4198"))).status).toBe(404)
    expect((await remote.handler(post("127.0.0.1:4198", "http://127.0.0.1:4198"))).status).toBe(403)
    expect((await local.handler(request("127.0.0.1:4198"))).status).toBe(200)
    expect((await local.handler(request("localhost:4198"))).status).toBe(200)
    expect((await local.handler(request("attacker.example:4198"))).status).toBe(404)
    expect((await local.handler(post("attacker.example:4198", "http://attacker.example:4198"))).status).toBe(403)
    expect((await local.handler(post("127.0.0.1:4198", "http://attacker.example:4198"))).status).toBe(403)
    expect((await local.handler(post("127.0.0.1:4198", "http://127.0.0.1:4198", "cross-site"))).status).toBe(403)
    expect(
      (
        await local.handler(
          post("127.0.0.1:4198", "http://127.0.0.1:4198", "same-origin", { "x-forwarded-for": "127.0.0.1" }),
        )
      ).status,
    ).toBe(403)
    expect((await local.handler(post("127.0.0.1:4198", "http://127.0.0.1:4198"))).status).toBe(400)
  } finally {
    await Promise.all([untrusted.dispose(), remote.dispose(), local.dispose()])
  }
})
