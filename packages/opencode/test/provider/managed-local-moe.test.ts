import { afterEach, expect, test } from "bun:test"
import { streamText } from "ai"
import { Effect } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { Env } from "@/env"
import { Plugin } from "@/plugin"
import { Provider } from "@/provider/provider"
import { ManagedLocalMoe } from "@/provider/managed-local-moe"
import { disposeAllInstances, provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

afterEach(async () => {
  await ManagedLocalMoe.shutdownManagedModels()
  await disposeAllInstances()
})

test("uses exact model IDs, shard sizes, and measured cache limits", () => {
  expect(ManagedLocalMoe.requestModel(JSON.stringify({ model: "qwen3-coder-next-80b-a3b" }))).toBe(
    "qwen3-coder-next-80b-a3b",
  )
  expect(() => ManagedLocalMoe.requestModel(JSON.stringify({ model: "../private" }))).toThrow("Unknown local MoE model")
  const model = ManagedLocalMoe.modelSpec("qwen4-35b-a3b", "/models")
  expect(model.files).toHaveLength(2)
  expect(model.sizes).toEqual([23664328800, 11520258240])
  expect(model.args).toContain("--cpu-moe")
  expect(ManagedLocalMoe.modelSpec("qwen3-coder-next-80b-a3b", "/models").args).toContain("4096")
  const ram = ManagedLocalMoe.modelSpec("lfm25-24b-a2b", "/models", true)
  expect(ram.args).toContain("--cpu-moe")
  expect(ram.args).not.toContain("--dstorage-moe")
  expect(ram.ram).toBe(24576)
  expect(ram.ctx).toBe(24576)
  expect(ram.ubatch).toBe(256)
})

test("rejects non-loopback targets and arbitrary model names before spawning", async () => {
  const fetch = ManagedLocalMoe.managedFetch({ runtimeDir: "/missing", modelRoot: "/missing" })
  await expect(fetch("https://example.com/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toThrow(
    "only accepts local chat",
  )
  await expect(
    fetch("http://127.0.0.1:1/v1/chat/completions", { method: "POST", body: '{"model":"unknown"}' }),
  ).rejects.toThrow("Unknown local MoE")
})

const it = testEffect(
  LayerNode.compile(LayerNode.group([Provider.node, Env.node, Plugin.node, CrossSpawnSpawner.node])),
)

it.live(
  "actual configured provider exposes model and fails at local file admission, not the dummy network endpoint",
  () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const provider = yield* Provider.Service
          const model = yield* provider.getModel(ProviderV2.ID.make("local-moe"), ModelV2.ID.make("lfm25-24b-a2b"))
          const providers = yield* provider.list()
          expect(providers[ProviderV2.ID.make("local-moe")].models[ModelV2.ID.make("lfm25-24b-a2b")]).toBeDefined()
          const result = streamText({ model: yield* provider.getLanguage(model), prompt: "hi", maxRetries: 0 })
          const events = yield* Effect.promise(async () => {
            const items = []
            for await (const part of result.fullStream) items.push(part)
            return items
          })
          const error = events.find((part) => part.type === "error")
          expect(error).toBeDefined()
          expect(String(error?.error)).toContain("/missing-moe-models/")
        }),
      {
        config: {
          provider: {
            "local-moe": {
              name: "Local MoE",
              npm: "@ai-sdk/openai-compatible",
              options: {
                baseURL: "http://127.0.0.1:1/v1",
                runtimeDir: "/missing-runtime",
                modelRoot: "/missing-moe-models",
                apiKey: "local-managed",
              },
              models: { "lfm25-24b-a2b": { name: "LFM", limit: { context: 8192, output: 1024 } } },
            },
          },
        },
      },
    ),
)
