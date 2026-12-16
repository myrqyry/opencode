import { describe, expect, test } from "bun:test"
import { LLM } from "@opencode-ai/llm"
import { OpenAICompatible } from "@opencode-ai/llm/providers"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { APICallError } from "ai"
import { ProviderError } from "@/provider/error"
import { Zen } from "@/session/llm/zen"

// This model exists only in the parent catalog, outside the SDK snapshot.
const modelID = "fixture-free"
const baseURL = "https://opencode.ai/inference/openai/v1"
const model = OpenAICompatible.configure({ provider: "opencode", baseURL }).model(modelID)
const read = {
  name: "read",
  description: "Read a file",
  inputSchema: { type: "object", properties: { filePath: { type: "string" } } },
}
const request = LLM.request({ model, system: "Only read files", prompt: "Read the probe", tools: [read] })

function chunk(delta: object, finish_reason: string | null = null) {
  return (
    "data: " +
    JSON.stringify({
      id: "chatcmpl-test",
      created: 1,
      model: modelID,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta, finish_reason }],
    }) +
    "\n\n"
  )
}
function response(text: string) {
  return new Response(text + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
}
async function decode(req: Request) {
  const data = new Uint8Array(await req.arrayBuffer())
  return JSON.parse(new TextDecoder().decode(data[0] === 31 ? Bun.gunzipSync(data) : data))
}

const options = { modelID, apiKey: "test-key", request, catalog: import.meta.dir + "/fixtures/zen.json" }

describe("OpenCode Zen", () => {
  test("uses the embedded engine only for native free models at the official endpoint", () => {
    const free = {
      providerID: ProviderV2.ID.make("opencode"),
      id: ModelV2.ID.make(modelID),
      api: { id: modelID, npm: "@ai-sdk/openai-compatible", url: baseURL },
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    }
    expect(Zen.supports(free, {})).toBe(true)
    expect(Zen.supports({ ...free, providerID: ProviderV2.ID.make("opencode-go") }, {})).toBe(false)
    expect(Zen.supports({ ...free, cost: { ...free.cost, output: 1 } }, {})).toBe(false)
    expect(Zen.supports({ ...free, api: { ...free.api, id: "paid" } }, {})).toBe(false)
    expect(Zen.supports(free, { baseURL: "http://localhost:3000" })).toBe(false)
  })
  test("passes only the parent session tools and returns a single call without running it", async () => {
    const requests: Request[] = []
    const events = await Array.fromAsync(
      Zen.stream({
        ...options,
        signal: AbortSignal.timeout(12000),
        fetch: async (url, init) => {
          requests.push(new Request(url, init))
          return response(
            chunk({ role: "assistant", content: "Reading" }) +
              chunk({
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: { name: "read", arguments: '{"filePath":"probe.txt"}' },
                  },
                ],
              }) +
              chunk({}, "tool_calls"),
          )
        },
      }),
    )
    expect(requests).toHaveLength(1)
    expect(requests[0].url).toBe(baseURL + "/chat/completions")
    expect(requests[0].headers.get("authorization") === "Bearer test-key").toBe(true)
    const body = await decode(requests[0])
    expect(body.model).toBe(modelID)
    expect(body.tools).toHaveLength(1)
    expect(body.tools[0].function.name).toBe("read")
    expect(body.messages).toEqual([
      { role: "system", content: "Only read files" },
      { role: "user", content: "Read the probe" },
    ])
    expect(events.filter((e) => e.type === "tool-call")).toMatchObject([
      { name: "read", id: "call_1", input: { filePath: "probe.txt" } },
    ])
    expect(events.at(-1)).toMatchObject({ type: "finish", reason: "tool-calls" })
  }, 16000)
  test("streams text after the parent supplies the tool result", async () => {
    const requests: Request[] = []
    const follow = LLM.request({
      model,
      messages: [
        { role: "user", content: "Read the probe" },
        {
          role: "assistant",
          content: [{ type: "tool-call", name: "read", id: "call_1", input: { filePath: "probe.txt" } }],
        },
        {
          role: "tool",
          content: [{ type: "tool-result", name: "read", id: "call_1", result: { type: "text", value: "ORCHID" } }],
        },
      ],
      tools: [read],
    })
    const events = await Array.fromAsync(
      Zen.stream({
        ...options,
        request: follow,
        signal: AbortSignal.timeout(12000),
        fetch: async (url, init) => {
          requests.push(new Request(url, init))
          return response(chunk({ role: "assistant", content: "ORCHID" }) + chunk({}, "stop"))
        },
      }),
    )
    expect(requests).toHaveLength(1)
    const body = await decode(requests[0])
    expect(body.messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_1", content: "ORCHID" })
    expect(events.filter((e) => e.type === "text-delta")).toMatchObject([{ text: "ORCHID" }])
    expect(events.at(-1)).toMatchObject({ type: "finish", reason: "stop" })
  }, 16000)
  test("sends a title request without tools or an extra SDK turn", async () => {
    const requests: Request[] = []
    const events = await Array.fromAsync(
      Zen.stream({
        ...options,
        request: LLM.request({ model, prompt: "Name this chat" }),
        signal: AbortSignal.timeout(12000),
        fetch: async (url, init) => {
          requests.push(new Request(url, init))
          return response(chunk({ role: "assistant", content: "Title" }) + chunk({}, "stop"))
        },
      }),
    )
    expect(requests).toHaveLength(1)
    const body = await decode(requests[0])
    expect(body.model).toBe(modelID)
    expect(body.tools ?? []).toHaveLength(0)
    expect(events.at(-1)).toMatchObject({ type: "finish", reason: "stop" })
  }, 16000)
  test("cancelling the parent session aborts the in-flight request", async () => {
    const controller = new AbortController()
    const received = Promise.withResolvers<AbortSignal>()
    const run = Array.fromAsync(
      Zen.stream({
        ...options,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
        fetch: async (url, init) => {
          const req = new Request(url, init)
          received.resolve(req.signal)
          return new Promise<Response>((_, reject) => {
            req.signal.addEventListener("abort", () => reject(req.signal.reason), { once: true })
          })
        },
      }),
    )
    const signal = await received.promise
    controller.abort()
    await expect(run).rejects.toBeDefined()
    expect(signal.aborted).toBe(true)
  }, 16000)
  test("returns a quota error once and preserves the provider delay", async () => {
    const attempts: string[] = []
    const run = Array.fromAsync(
      Zen.stream({
        ...options,
        signal: AbortSignal.timeout(12000),
        fetch: async () => {
          attempts.push(modelID)
          return Response.json(
            { type: "error", error: { type: "FreeUsageLimitError", message: "Free usage limit reached." } },
            { status: 429, headers: { "retry-after": "4329" } },
          )
        },
      }),
    )
    await expect(run).rejects.toMatchObject({ statusCode: 429, responseHeaders: { "retry-after-ms": "4329000" } })
    const error = await run.catch((error: unknown) => error)
    if (!APICallError.isInstance(error)) throw new Error("Expected an API error from the embedded engine")
    expect(ProviderError.parseAPICallError({ providerID: ProviderV2.ID.opencode, error })).toMatchObject({
      isRetryable: false,
      message: expect.stringContaining("73 minutes"),
    })
    expect(attempts).toHaveLength(1)
  }, 16000)
})
