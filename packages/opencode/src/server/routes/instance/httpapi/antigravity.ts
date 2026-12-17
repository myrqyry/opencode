import { ClientSideConnection, ndJsonStream } from "@agentclientprotocol/sdk"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { isAbsolute } from "node:path"
import { Writable } from "node:stream"
import { Effect } from "effect"
import { HttpRouter, HttpServerResponse } from "effect/unstable/http"
import { ServerAuth } from "@/server/auth"

type Reply = { token?: string; text?: string; stopped?: string; error?: string }
type Active = ReturnType<typeof startAgent>

export const antigravityRoute = (options: { binary?: string; profile?: string; loopbackPort?: number }) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      const auth = yield* ServerAuth.Config
      const { binary, profile } = options
      const passwordProtected = ServerAuth.required(auth)
      const loopbackHost = options.loopbackPort ? `127.0.0.1:${options.loopbackPort}` : undefined
      const enabled =
        binary && profile && isAbsolute(binary) && isAbsolute(profile) && (passwordProtected || loopbackHost)
      const respond = (body: Reply, status = 200) =>
        HttpServerResponse.jsonUnsafe(body, { status, headers: { "cache-control": "no-store" } })
      yield* router.add("GET", "/internal/antigravity", (request) =>
        Effect.succeed(
          enabled && (passwordProtected || request.headers.host === loopbackHost) ? respond({}) : respond({}, 404),
        ),
      )
      if (!enabled) return
      let active: Active | undefined
      yield* Effect.addFinalizer(() => Effect.sync(() => active?.close()))
      yield* router.add("POST", "/internal/antigravity", (request) =>
        Effect.gen(function* () {
          if (request.headers["sec-fetch-site"] !== "same-origin" || request.headers["sec-fetch-mode"] === "navigate")
            return respond({ error: "forbidden" }, 403)
          if (
            !passwordProtected &&
            (request.headers.host !== loopbackHost || request.headers.origin !== `http://${loopbackHost}`)
          )
            return respond({ error: "forbidden" }, 403)
          if (!/^application\/json(?:;|$)/i.test(request.headers["content-type"] ?? ""))
            return respond({ error: "badRequest" }, 415)
          const length = Number(request.headers["content-length"])
          if (!Number.isSafeInteger(length) || length <= 0 || length > 48_000)
            return respond({ error: "badRequest" }, 413)
          const input = yield* request.json.pipe(Effect.orElseSucceed(() => undefined))
          if (!input || typeof input !== "object" || !("action" in input)) return respond({ error: "badRequest" }, 400)
          if (input.action === "open") {
            if (active) return respond({ error: "busy" }, 409)
            const cwd =
              "directory" in input && typeof input.directory === "string" && isAbsolute(input.directory)
                ? input.directory
                : undefined
            if (!cwd || cwd.length > 4096 || cwd.includes("\0")) return respond({ error: "badRequest" }, 400)
            const agent = startAgent(binary, profile, cwd, () => {
              if (active === agent) active = undefined
            })
            active = agent
            const result = yield* Effect.promise((signal) => agent.open(signal))
            return respond(result, result.error ? 502 : 200)
          }
          const agent = active
          if (!agent || !("token" in input) || input.token !== agent.token) return respond({ error: "closed" }, 404)
          if (input.action === "close") {
            agent.close()
            return respond({})
          }
          if (
            input.action !== "prompt" ||
            !("text" in input) ||
            typeof input.text !== "string" ||
            !input.text.trim() ||
            input.text.length > 12_000
          )
            return respond({ error: "badRequest" }, 400)
          const text = input.text
          const result = yield* Effect.promise((signal) => agent.prompt(text, signal))
          return respond(result, result.error === "busy" ? 409 : result.error ? 502 : 200)
        }),
      )
    }),
  )

function startAgent(binary: string, profile: string, cwd: string, release: () => void) {
  const token = randomUUID()
  const env = Object.fromEntries(
    [
      "PATH",
      "LANG",
      "LC_ALL",
      "USER",
      "LOGNAME",
      "XDG_RUNTIME_DIR",
      "DBUS_SESSION_BUS_ADDRESS",
      "XDG_CONFIG_HOME",
    ].flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : [])),
  )
  const child = spawn(binary, ["acp", "--sandbox", "--gemini-dir", profile], {
    cwd,
    env: { ...env, HOME: homedir() },
    stdio: ["pipe", "pipe", "ignore"],
  })
  let closed = false
  let session: string | undefined
  let output: string | undefined
  let idle: ReturnType<typeof setTimeout> | undefined
  const close = () => {
    if (closed) return
    closed = true
    clearTimeout(idle)
    child.stdin.destroy()
    child.stdout.destroy()
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill()
      const force = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      }, 1500).unref()
      child.once("exit", () => clearTimeout(force))
    }
    release()
  }
  child.once("error", close)
  child.once("exit", close)
  const connection = new ClientSideConnection(
    () => ({
      async requestPermission() {
        return { outcome: { outcome: "cancelled" } }
      },
      async sessionUpdate({ sessionId, update }) {
        if (
          sessionId !== session ||
          output === undefined ||
          update.sessionUpdate !== "agent_message_chunk" ||
          update.content.type !== "text"
        )
          return
        if (output.length + update.content.text.length > 160_000) {
          close()
          return
        }
        output += update.content.text
      },
    }),
    ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      new ReadableStream<Uint8Array>({
        start(stream) {
          child.stdout.on("data", (chunk: Buffer) => stream.enqueue(new Uint8Array(chunk)))
          child.stdout.once("error", (error) => stream.error(error))
          child.stdout.once("close", () => {
            if (stream.desiredSize !== null) stream.close()
          })
        },
      }),
    ),
  )
  const disconnected = connection.closed.then(() => {
    close()
    return { error: "closed" }
  })
  void disconnected.catch(close)
  const keep = () => {
    clearTimeout(idle)
    if (!closed) idle = setTimeout(close, 5 * 60_000).unref()
  }
  async function run(signal: AbortSignal, limit: number, work: () => Promise<Reply>): Promise<Reply> {
    const timer = AbortSignal.timeout(limit)
    const abort = AbortSignal.any([signal, timer])
    if (abort.aborted) {
      close()
      return { error: "closed" }
    }
    let stop: () => void = close
    const cancelled = new Promise<Reply>((resolve) => {
      stop = () => {
        resolve({ error: timer.aborted ? "timeout" : "closed" })
        close()
      }
      abort.addEventListener("abort", stop, { once: true })
    })
    try {
      return await Promise.race([work(), disconnected, cancelled])
    } catch (error) {
      close()
      const unauthenticated = error && typeof error === "object" && "code" in error && error.code === -32000
      return { error: unauthenticated ? "signIn" : "failed" }
    } finally {
      abort.removeEventListener("abort", stop)
    }
  }
  return {
    token,
    close,
    open: (signal: AbortSignal) =>
      run(signal, 20_000, async () => {
        const info = await connection.initialize({ protocolVersion: 1, clientCapabilities: {} })
        if (info.protocolVersion !== 1) {
          close()
          return { error: "failed" }
        }
        session = (await connection.newSession({ cwd, mcpServers: [] })).sessionId
        keep()
        return { token }
      }),
    async prompt(text: string, signal: AbortSignal): Promise<Reply> {
      if (closed || !session) return { error: "closed" }
      if (output !== undefined) return { error: "busy" }
      const sessionId = session
      output = ""
      clearTimeout(idle)
      try {
        return await run(signal, 120_000, async () => {
          const result = await connection.prompt({ sessionId, prompt: [{ type: "text", text }] })
          return { text: output, stopped: result.stopReason }
        })
      } finally {
        output = undefined
        keep()
      }
    },
  }
}
