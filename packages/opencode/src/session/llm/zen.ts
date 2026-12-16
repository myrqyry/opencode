import type { Provider } from "@/provider/provider"
import { Global } from "@opencode-ai/core/global"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Hash } from "@opencode-ai/core/util/hash"
import { LLMEvent, type LLMRequest } from "@opencode-ai/llm"
import type { OpenCode } from "@opencode/sdk"
import { APICallError } from "ai"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import pkg from "../../../package.json"

const base = "https://opencode.ai/inference/openai/v1"

export function supports(
  model: Pick<Provider.Model, "providerID" | "id" | "api" | "cost">,
  options: Provider.Info["options"],
) {
  return (
    model.providerID === "opencode" &&
    model.id === model.api.id &&
    model.id.endsWith("-free") &&
    model.cost.input === 0 &&
    model.cost.output === 0 &&
    model.api.url === base &&
    (model.api.npm === "@ai-sdk/openai-compatible" || model.api.npm === "@ai-sdk/openai") &&
    (!options.baseURL || options.baseURL === base) &&
    !options.fetch
  )
}

type Options = {
  readonly modelID: string
  readonly apiKey: string
  readonly request: LLMRequest
  readonly signal: AbortSignal
  readonly fetch?: OpenCode.CreateOptions["fetch"]
  readonly catalog?: string
}

// The installed OpenCode SDK owns one model step. The fork owns durable history,
// permission checks, tool execution and continuation. No second listener or database.
export async function* stream(input: Options): AsyncGenerator<LLMEvent> {
  input.signal.throwIfAborted()
  const { OpenCode } = await import("@opencode/sdk")
  const { Message, Media } = await import("@opencode/ai")
  // V2 checks parts against their roles and represents attachments as Media assets.
  const messages = input.request.messages.map((m) =>
    Message.make({
      role: m.role,
      content: m.content.map((p) =>
        p.type === "media" ? { type: "media", media: Media.make(p.data, p.mediaType), filename: p.filename } : p,
      ),
    } as Parameters<typeof Message.make>[0]),
  )
  const source = Flag.OPENCODE_MODELS_URL
  const filename =
    source && source !== "https://models.opencode.ai" ? `models-${Hash.fast(source)}.json` : "models.json"
  const catalog = input.catalog ?? Flag.OPENCODE_MODELS_PATH ?? path.join(Global.Path.cache, filename)
  const directory = await mkdtemp(path.join(os.tmpdir(), "opencode-zen-"))
  const location = { directory }
  const model = { providerID: "opencode", id: input.modelID }
  const request = input.request
  const tools = request.toolChoice?.type === "none" ? [] : request.tools.filter((t) => t.name !== "invalid")
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, input.signal])
  let prepared = false
  let sent = false
  try {
    await using sdk = await OpenCode.create({
      app: { name: "meristem", channel: "sdk", version: pkg.dependencies["@opencode/sdk"] },
      database: { path: ":memory:" },
      config: {
        directory,
        project: false,
        claude: false,
        content: JSON.stringify({
          model: "opencode/" + model.id,
          small_model: "opencode/" + model.id,
          snapshot: false,
          providers: { opencode: { settings: { apiKey: input.apiKey } } },
        }),
      },
      instructions: { claude: false },
      fs: { filewatcher: false, fff: false },
      // Use the parent's refreshed catalog. New Zen releases can postdate the SDK snapshot.
      models: { file: existsSync(catalog) ? catalog : undefined, fetch: false },
      fetch: async (url, init) => {
        const req = new Request(url, init)
        if (req.method !== "POST" || ![base + "/chat/completions", base + "/responses"].includes(req.url))
          return new Response(null, { status: 403 })
        if (!prepared) throw new Error("Missing parent session context")
        if (sent) throw new Error("A second OpenCode model request was blocked")
        sent = true
        return (input.fetch ?? fetch)(req, { signal: AbortSignal.any([signal, req.signal]), redirect: "error" })
      },
      plugins: [
        {
          id: "meristem-session",
          async setup(ctx) {
            await ctx.tool.transform((editor) => {
              for (const tool of editor.list()) editor.remove(tool.id)
              for (const tool of tools)
                editor.add({
                  name: tool.name,
                  description: tool.description,
                  input: tool.inputSchema,
                  options: { codemode: false },
                  // Only schemas cross this boundary. Never execute a tool in the embedded Session.
                  async execute() {
                    throw new Error("Tool execution belongs to the parent session")
                  },
                })
            })
            await ctx.session.hook("context", (ctx) => {
              ctx.system = [...request.system]
              ctx.messages = messages
              ctx.tools = Object.fromEntries(
                tools.map((t) => [t.name, { description: t.description, input: t.inputSchema }]),
              )
              Object.assign(ctx.options, request.generation)
              prepared = true
            })
          },
        },
      ],
    })
    const session = await sdk.sessions.create({ location, model, title: "Meristem model step" }, { signal })
    const sessionID = session.id
    const events = sdk.events.subscribe({ signal })[Symbol.asyncIterator]()
    await events.next()
    const names = new Map<string, string>()
    try {
      await sdk.sessions.prompt({ sessionID, text: "Continue the supplied conversation." }, { signal })
      while (true) {
        const next = await events.next()
        if (next.done) throw new Error("OpenCode closed the stream before the model step finished")
        const event = next.value
        if (!("sessionID" in event.data) || event.data.sessionID !== sessionID) continue
        switch (event.type) {
          case "session.step.started":
            yield LLMEvent.stepStart({ index: 0 })
            break
          case "session.text.started":
            yield LLMEvent.textStart({ id: String(event.data.ordinal) })
            break
          case "session.text.delta":
            yield LLMEvent.textDelta({ id: String(event.data.ordinal), text: event.data.delta })
            break
          case "session.text.ended":
            yield LLMEvent.textEnd({ id: String(event.data.ordinal) })
            break
          case "session.reasoning.started":
            yield LLMEvent.reasoningStart({ id: String(event.data.ordinal) })
            break
          case "session.reasoning.delta":
            yield LLMEvent.reasoningDelta({ id: String(event.data.ordinal), text: event.data.delta })
            break
          case "session.reasoning.ended":
            yield LLMEvent.reasoningEnd({ id: String(event.data.ordinal) })
            break
          case "session.tool.input.started": {
            names.set(event.data.id, event.data.name)
            yield LLMEvent.toolInputStart({ id: event.data.id, name: event.data.name })
            break
          }
          case "session.tool.called": {
            const name = names.get(event.data.id)
            if (!name || event.data.executed || !tools.some((t) => t.name === name))
              throw new Error("Unexpected OpenCode tool call: " + name)
            yield LLMEvent.toolCall({ id: event.data.id, name, input: event.data.input })
            break
          }
          case "session.step.ended": {
            const tokens = event.data.tokens
            const usage = {
              inputTokens: tokens.input + tokens.cache.read + tokens.cache.write,
              outputTokens: tokens.output + tokens.reasoning,
              reasoningTokens: tokens.reasoning,
              cacheReadInputTokens: tokens.cache.read,
              cacheWriteInputTokens: tokens.cache.write,
            }
            const reason = names.size ? "tool-calls" : event.data.finish
            yield LLMEvent.stepFinish({ index: 0, reason, usage })
            yield LLMEvent.finish({ reason, usage })
            return
          }
          case "session.step.failed":
          case "session.execution.failed":
          case "session.retry.scheduled": {
            const error = event.data.error
            throw new APICallError({
              message: error.message,
              url: base,
              requestBodyValues: {},
              statusCode: error.status,
              responseBody: error.response?.body,
              responseHeaders:
                error.retryAfterMs === undefined ? undefined : { "retry-after-ms": String(error.retryAfterMs) },
              isRetryable: event.type === "session.retry.scheduled",
            })
          }
          case "session.execution.interrupted":
          case "session.execution.succeeded":
            throw new Error("OpenCode ended before returning a model step")
        }
      }
    } finally {
      controller.abort()
      await events.return?.()
      await sdk.sessions.interrupt({ sessionID })
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export * as Zen from "./zen"
