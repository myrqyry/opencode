import { ClientSideConnection, ndJsonStream, type SessionConfigOption } from "@agentclientprotocol/sdk"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { isAbsolute } from "node:path"
import { Writable } from "node:stream"
import { Effect, Option } from "effect"
import { HttpRouter, HttpServerResponse, type HttpServerRequest } from "effect/unstable/http"
import { ServerAuth } from "@/server/auth"

type Models = { current: string; choices: { id: string; name: string }[] }
type ModelOption = Models & { configId: string }
type Reply = { token?: string; text?: string; stopped?: string; error?: string; models?: Models }
type Active = ReturnType<typeof startAgent>

export const antigravityRoute = (options: {
  binary?: string
  profile?: string
  loopbackPort?: number
  configFile?: string
}) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      const auth = yield* ServerAuth.Config
      const config = yield* Effect.promise(() => readConfig(options.configFile))
      const binary = options.binary ?? config?.binary
      const profile = options.profile ?? config?.profile
      const passwordProtected = ServerAuth.required(auth)
      const enabled =
        binary && profile && isAbsolute(binary) && isAbsolute(profile) && (passwordProtected || options.loopbackPort)
      const respond = (body: Reply, status = 200) =>
        HttpServerResponse.jsonUnsafe(body, { status, headers: { "cache-control": "no-store" } })
      yield* router.add("GET", "/internal/antigravity", (request) =>
        Effect.succeed(
          enabled && (passwordProtected || localRequest(request, options.loopbackPort))
            ? respond({})
            : respond({}, 404),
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
            (!localRequest(request, options.loopbackPort) ||
              request.headers.origin !== `http://${request.headers.host}`)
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
          if (input.action === "model" && "model" in input && typeof input.model === "string") {
            const model = input.model
            const result = yield* Effect.promise((signal) => agent.setModel(model, signal))
            return respond(
              result,
              result.error === "unknownModel" ? 400 : result.error === "busy" ? 409 : result.error ? 502 : 200,
            )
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

async function readConfig(configFile?: string) {
  if (!configFile) return
  const file = Bun.file(configFile)
  if (!(await file.exists()) || file.size > 16_384) return
  const data: unknown = await file.json().catch(() => undefined)
  if (!data || typeof data !== "object" || !("binary" in data) || !("profile" in data)) return
  if (typeof data.binary !== "string" || typeof data.profile !== "string") return
  return { binary: data.binary, profile: data.profile }
}

function localRequest(request: HttpServerRequest.HttpServerRequest, port?: number) {
  if (!port || ![`127.0.0.1:${port}`, `localhost:${port}`].includes(request.headers.host ?? "")) return false
  if (
    request.headers.forwarded ||
    request.headers["x-forwarded-for"] ||
    request.headers["x-forwarded-host"] ||
    request.headers["x-forwarded-proto"]
  )
    return false
  const peer = Option.getOrUndefined(request.remoteAddress)
  return peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1"
}

function modelOptions(options: readonly SessionConfigOption[] | null | undefined): ModelOption | undefined {
  const model = options?.find((item) => item.type === "select" && (item.category === "model" || item.id === "model"))
  if (model?.type !== "select") return
  const choices = model.options
    .flatMap((entry) => ("value" in entry ? [entry] : entry.options))
    .slice(0, 100)
    .map((entry) => ({ id: entry.value, name: entry.name }))
  return { configId: model.id, current: model.currentValue, choices }
}

function publicModels(model: ModelOption | undefined): Models | undefined {
  return model && { current: model.current, choices: model.choices }
}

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
  let models: ModelOption | undefined
  let choosing = false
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
        if (sessionId !== session) return
        if (update.sessionUpdate === "config_option_update") models = modelOptions(update.configOptions)
        if (output === undefined || update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text")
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
        const opened = await connection.newSession({ cwd, mcpServers: [] })
        session = opened.sessionId
        models = modelOptions(opened.configOptions)
        keep()
        return { token, models: publicModels(models) }
      }),
    async setModel(model: string, signal: AbortSignal): Promise<Reply> {
      if (closed || !session) return { error: "closed" }
      if (output !== undefined || choosing) return { error: "busy" }
      if (!models || !models.choices.some((choice) => choice.id === model)) return { error: "unknownModel" }
      const sessionId = session
      const configId = models.configId
      choosing = true
      clearTimeout(idle)
      try {
        return await run(signal, 20_000, async () => {
          const changed = await connection.setSessionConfigOption({ sessionId, configId, value: model })
          models = modelOptions(changed.configOptions)
          return { models: publicModels(models) }
        })
      } finally {
        choosing = false
        keep()
      }
    },
    async prompt(text: string, signal: AbortSignal): Promise<Reply> {
      if (closed || !session) return { error: "closed" }
      if (output !== undefined || choosing) return { error: "busy" }
      const sessionId = session
      output = ""
      clearTimeout(idle)
      try {
        return await run(signal, 120_000, async () => {
          const result = await connection.prompt({ sessionId, prompt: [{ type: "text", text }] })
          return { text: output, stopped: result.stopReason, models: publicModels(models) }
        })
      } finally {
        output = undefined
        keep()
      }
    },
  }
}
