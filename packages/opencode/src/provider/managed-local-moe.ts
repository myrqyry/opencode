import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { randomBytes } from "node:crypto"
import os from "node:os"
import path from "node:path"

const IDs = ["lfm25-24b-a2b", "qwen4-35b-a3b", "qwen3-coder-next-80b-a3b"] as const
type ModelID = (typeof IDs)[number]
type Child = ReturnType<typeof Bun.spawn<"ignore", "ignore", "pipe">>
type Running = {
  id: ModelID
  child: Child
  url: string
  key: string
  dir: string
  guard?: ReturnType<typeof setInterval>
}
type Setup = { runtimeDir: string; modelRoot: string; qwenRuntimeDir?: string; lfmCpuExperts: boolean }
const managers = new Map<string, Manager>()
const streamingEnv = {
  GGML_CUDA_DISABLE_GRAPHS: "1",
  LLAMA_GDS_PLAIN_READ: "1",
  LLAMA_GDS_USE_BATCH: "0",
  LLAMA_GDS_READ_THREADS: "4",
  LLAMA_DSTORAGE_EVICT_TO_RAM: "1",
  LLAMA_DSTORAGE_EVICT_TO_RAM_MIN_DECODE_HITS: "2",
}

export function managedFetch(options: Record<string, unknown>) {
  const runtimeDir = options.runtimeDir
  const modelRoot = options.modelRoot
  if (
    typeof runtimeDir !== "string" ||
    !path.isAbsolute(runtimeDir) ||
    typeof modelRoot !== "string" ||
    !path.isAbsolute(modelRoot)
  ) {
    return async () => {
      throw new Error("Local MoE requires absolute runtimeDir and modelRoot settings")
    }
  }
  const qwenRuntimeDir =
    typeof options.qwenRuntimeDir === "string" && path.isAbsolute(options.qwenRuntimeDir)
      ? options.qwenRuntimeDir
      : undefined
  const lfmCpuExperts = options.lfmCpuExperts === true
  const key = JSON.stringify([runtimeDir, modelRoot, qwenRuntimeDir, lfmCpuExperts])
  const current = managers.get(key) ?? new Manager({ runtimeDir, modelRoot, qwenRuntimeDir, lfmCpuExperts })
  managers.set(key, current)
  return current.fetch.bind(current)
}

export function modelSpec(id: ModelID, root: string, lfmCpuExperts = false) {
  if (id === "lfm25-24b-a2b") {
    return {
      files: [path.join(root, "LFM2.5-24B-A2B-Uncensored-AD/LFM2.5-24B-A2B-Uncensored-AD-Q4_K_M.gguf")],
      sizes: [15359771360],
      gpu: 4600,
      ram: lfmCpuExperts ? 24576 : 12500,
      ctx: 24576,
      batch: lfmCpuExperts ? 512 : 128,
      ubatch: lfmCpuExperts ? 256 : 64,
      args: lfmCpuExperts
        ? ["-ngl", "99", "--cpu-moe", "--no-repack", "-t", "8", "-tb", "8", "-fa", "on", "-ctk", "q8_0", "-ctv", "q8_0"]
        : [
            "-ngl",
            "99",
            "-t",
            "4",
            "-tb",
            "4",
            "-fa",
            "on",
            "-ctk",
            "q8_0",
            "-ctv",
            "q8_0",
            "--dstorage-moe",
            "--moe-gpu-cache-mib",
            "1536",
            "--moe-pinned-cache-mib",
            "2048",
          ],
      overrides: lfmCpuExperts ? { GGML_CUDA_DISABLE_GRAPHS: "1" } : streamingEnv,
    }
  }
  const small = id === "qwen4-35b-a3b"
  return {
    files: small
      ? [1, 2].map((n) =>
          path.join(
            root,
            "Qwen4-35B-A3B-abliterated/UD-Q4_K_M",
            "Qwen4-35B-A3B-abliterated-UD-Q4_K_M-0000" + n + "-of-00002.gguf",
          ),
        )
      : [path.join(root, "Qwen3-Coder-Next-80B-A3B/Qwen3-Coder-Next-Q4_K_M.gguf")],
    sizes: small ? [23664328800, 11520258240] : [48528320544],
    gpu: 5004,
    ram: small ? 36000 : 15000,
    ctx: 24576,
    batch: 128,
    ubatch: 64,
    args: small
      ? ["-ngl", "99", "--cpu-moe", "--no-repack", "-t", "8", "-tb", "8", "-fa", "on", "-ctk", "q8_0", "-ctv", "q8_0"]
      : [
          "-ngl",
          "99",
          "-t",
          "4",
          "-tb",
          "4",
          "-fa",
          "on",
          "-ctk",
          "q8_0",
          "-ctv",
          "q8_0",
          "--dstorage-moe",
          "--moe-gpu-cache-mib",
          "2304",
          "--moe-pinned-cache-mib",
          "4096",
        ],
    overrides: small ? {} : streamingEnv,
  }
}

function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}
async function freePort() {
  const server = createServer()
  return new Promise<number>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      if (!address || typeof address === "string") {
        server.close()
        reject(new Error("Unable to allocate loopback port"))
        return
      }
      server.close((error) => (error ? reject(error) : resolve(address.port)))
    })
  })
}

async function resources() {
  const query = Bun.spawn(["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"], {
    stdout: "pipe",
    stderr: "ignore",
  })
  const timeout = setTimeout(() => query.kill(), 5000)
  try {
    const output = (await new Response(query.stdout).text()).trim()
    if ((await query.exited) !== 0 || !/^\d+$/.test(output))
      throw new Error("Local MoE requires one available NVIDIA GPU")
    const mem = /^MemAvailable:\s+(\d+)/m.exec(await readFile("/proc/meminfo", "utf8"))
    const psi = /^full avg10=([\d.]+)/m.exec(await readFile("/proc/pressure/memory", "utf8"))
    if (!mem || !psi) throw new Error("Could not verify Linux memory headroom")
    return { gpu: Number(output), ram: Math.floor(Number(mem[1]) / 1024), pressure: Number(psi[1]) }
  } finally {
    clearTimeout(timeout)
  }
}

export function requestModel(body: string): ModelID {
  const data: unknown = JSON.parse(body)
  if (!data || typeof data !== "object" || !("model" in data) || !IDs.includes(data.model as ModelID))
    throw new Error("Unknown local MoE model")
  return data.model as ModelID
}

class Manager {
  private running?: Running
  private tail = Promise.resolve()
  private idle?: ReturnType<typeof setTimeout>
  private retiring?: Promise<void>
  constructor(private setup: Setup) {}

  // Serialise the complete response body, not merely the request headers:
  // switching models cannot interrupt another session's live generation.
  async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const req = new Request(input, init)
    const url = new URL(req.url)
    if (url.origin !== "http://127.0.0.1:1" || url.pathname !== "/v1/chat/completions" || req.method !== "POST") {
      throw new Error("Local MoE only accepts local chat requests")
    }
    const body = await req.text()
    const id = requestModel(body)
    if (process.env.OPENCODE_LOCAL_MOE_DIAGNOSTICS === "1") {
      const parsed = JSON.parse(body)
      console.error(
        "Local MoE request budget",
        JSON.stringify({
          model: id,
          messages: parsed.messages?.map((item: { role: string; content: unknown }) => ({
            role: item.role,
            bytes: Buffer.byteLength(JSON.stringify(item.content ?? "")),
          })),
          tools: parsed.tools?.length ?? 0,
          toolBytes: Buffer.byteLength(JSON.stringify(parsed.tools ?? [])),
          maxTokens: parsed.max_tokens ?? parsed.max_completion_tokens,
        }),
      )
    }
    const previous = this.tail
    let release!: () => void
    this.tail = new Promise<void>((resolve) => {
      release = resolve
    })
    let done = false
    const finish = () => {
      if (done) return
      done = true
      release()
      if (this.idle) clearTimeout(this.idle)
      this.idle = setTimeout(() => {
        void this.retireIfIdle()
      }, 120_000)
      this.idle.unref?.()
    }
    if (req.signal.aborted) {
      void previous.then(finish)
      req.signal.throwIfAborted()
    }
    let abortQueued!: () => void
    try {
      await Promise.race([
        previous,
        new Promise<never>((_, reject) => {
          abortQueued = () => reject(req.signal.reason)
          req.signal.addEventListener("abort", abortQueued, { once: true })
        }),
      ])
    } catch (error) {
      void previous.then(finish)
      throw error
    } finally {
      if (abortQueued) req.signal.removeEventListener("abort", abortQueued)
    }
    if (this.idle) clearTimeout(this.idle)
    try {
      req.signal.throwIfAborted()
      const engine = await this.ensure(id, req.signal)
      const headers = new Headers(req.headers)
      headers.set("authorization", "Bearer " + engine.key)
      const settings = { method: "POST", headers, body, signal: req.signal, timeout: false }
      const response = await fetch(engine.url + "/v1/chat/completions", settings).catch((error) => {
        if (engine.child.exitCode !== null || this.running !== engine)
          throw new Error("Local " + id + " engine stopped during inference (check RAM/VRAM headroom)", {
            cause: error,
          })
        throw error
      })
      if (!response.body) {
        finish()
        return response
      }
      const reader = response.body.getReader()
      const onAbort = () => {
        void reader
          .cancel(req.signal.reason)
          .catch(() => {})
          .finally(finish)
      }
      req.signal.addEventListener("abort", onAbort, { once: true })
      const close = () => {
        req.signal.removeEventListener("abort", onAbort)
        finish()
      }
      return new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const part = await reader.read()
              if (part.done) {
                controller.close()
                close()
                return
              }
              controller.enqueue(part.value)
            } catch (error) {
              controller.error(error)
              close()
            }
          },
          async cancel(reason) {
            try {
              await reader.cancel(reason)
            } finally {
              close()
            }
          },
        }),
        { status: response.status, statusText: response.statusText, headers: response.headers },
      )
    } catch (error) {
      finish()
      throw error
    }
  }

  private async retireIfIdle() {
    const previous = this.tail
    await previous
    if (previous !== this.tail) return
    let release!: () => void
    this.tail = new Promise<void>((resolve) => {
      release = resolve
    })
    try {
      await this.retire()
    } finally {
      release()
    }
  }

  private async retire() {
    if (this.retiring) return this.retiring
    const task = this.stop()
    this.retiring = task
    try {
      await task
    } finally {
      if (this.retiring === task) this.retiring = undefined
    }
  }

  private async stop() {
    const running = this.running
    if (!running) return
    this.running = undefined
    if (running.guard) clearInterval(running.guard)
    if (running.child.exitCode === null) {
      running.child.kill("SIGTERM")
      await Promise.race([running.child.exited, delay(4000)])
      if (running.child.exitCode === null) running.child.kill("SIGKILL")
      await running.child.exited
    }
    await rm(running.dir, { recursive: true, force: true })
  }

  private async ensure(id: ModelID, signal: AbortSignal): Promise<Running> {
    if (this.running?.id === id && this.running.child.exitCode === null) return this.running
    await this.retire()
    signal.throwIfAborted()
    const spec = modelSpec(id, this.setup.modelRoot, this.setup.lfmCpuExperts)
    for (const [index, file] of spec.files.entries()) {
      const info = await stat(file).catch(() => {
        throw new Error("Local model file is missing: " + file)
      })
      if (!info.isFile() || info.size !== spec.sizes[index])
        throw new Error("Local model file is missing or has an unexpected size: " + id)
    }
    const headroom = await resources()
    if (headroom.gpu < spec.gpu || headroom.ram < spec.ram || headroom.pressure >= 2) {
      throw new Error(
        "Not enough free memory for " +
          id +
          ": need " +
          spec.gpu +
          " MiB GPU and " +
          spec.ram +
          " MiB available system RAM",
      )
    }
    const port = await freePort()
    const dir = await mkdtemp(path.join(os.tmpdir(), "opencode-moe-"))
    const key = randomBytes(32).toString("hex")
    const keyfile = path.join(dir, "key")
    await writeFile(keyfile, key + "\n", { mode: 0o600 })
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([k, v]) =>
          typeof v === "string" && !/^(LLAMA_|GGML_|LD_PRELOAD$|LD_LIBRARY_PATH$|CUDA_VISIBLE_DEVICES$)/.test(k),
      ),
    ) as Record<string, string>
    const runtimeDir = id === "qwen4-35b-a3b" ? this.setup.qwenRuntimeDir : this.setup.runtimeDir
    if (!runtimeDir) {
      await rm(dir, { recursive: true, force: true })
      throw new Error("Qwen4 requires a compatible qwenRuntimeDir")
    }
    Object.assign(env, spec.overrides, {
      LD_LIBRARY_PATH:
        runtimeDir + (id === "qwen4-35b-a3b" ? ":/usr/local/cuda-12.8/lib64" : ":/usr/local/cuda-12.9/lib64"),
    })
    const binary = path.join(runtimeDir, "llama-server")
    const args = [
      binary,
      "-m",
      spec.files[0],
      "-a",
      id,
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--api-key-file",
      keyfile,
      "--no-webui",
      "--no-warmup",
      "-fit",
      "off",
      "-c",
      String(spec.ctx),
      "-b",
      String(spec.batch),
      "-ub",
      String(spec.ubatch),
      "-np",
      "1",
      "--no-cont-batching",
      "--cache-ram",
      "0",
      "--reasoning",
      id === "lfm25-24b-a2b" ? "auto" : "off",
      ...(id === "lfm25-24b-a2b" ? ["--reasoning-format", "deepseek"] : []),
      "--spec-type",
      "none",
      ...spec.args,
    ]
    try {
      const child = Bun.spawn(["/usr/bin/setpriv", "--pdeathsig", "KILL", "--", ...args], {
        env,
        stdout: "ignore",
        stderr: "pipe",
        stdin: "ignore",
      })
      const running: Running = { id, child, url: "http://127.0.0.1:" + port, key, dir }
      this.running = running
      let startupLog = ""
      let ready = false
      void (async () => {
        const decoder = new TextDecoder()
        const reader = child.stderr.getReader()
        try {
          while (true) {
            const part = await reader.read()
            if (part.done) break
            if (!ready) startupLog = (startupLog + decoder.decode(part.value, { stream: true })).slice(-2500)
          }
        } finally {
          reader.releaseLock()
        }
      })().catch(() => {})
      let busy = false
      let bad = 0
      let guardReason = ""
      running.guard = setInterval(async () => {
        if (busy || this.running !== running) return
        busy = true
        try {
          const now = await resources()
          bad = now.gpu < 750 || now.ram < 8500 || now.pressure > 3 ? bad + 1 : 0
          if (bad >= 2 && this.running === running) {
            guardReason = "Memory pressure guard stopped the engine"
            await this.retire()
          }
        } catch {
          if (this.running === running) await this.retire()
        } finally {
          busy = false
        }
      }, 2000)
      running.guard.unref?.()
      const max = Date.now() + 120_000
      while (Date.now() < max) {
        signal.throwIfAborted()
        if (this.running !== running || child.exitCode !== null)
          throw new Error(
            "Local engine stopped while starting " +
              id +
              ": " +
              (guardReason || startupLog.replace(/api_keys: .*/g, "api_keys: [redacted]")),
          )
        const response = await fetch(running.url + "/v1/models", {
          headers: { authorization: "Bearer " + key },
          signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
        }).catch(() => undefined)
        if (response?.ok) {
          const models = (await response.json()) as { data?: { id: string }[] }
          if (models.data?.some((model) => model.id === id)) {
            ready = true
            return running
          }
        }
        await delay(500)
      }
      throw new Error("Local engine startup timed out: " + id)
    } catch (error) {
      await this.retire()
      await rm(dir, { recursive: true, force: true })
      throw error
    }
  }

  async shutdown() {
    if (this.idle) clearTimeout(this.idle)
    await this.retire()
  }

  stopAtExit() {
    this.running?.child.kill("SIGTERM")
  }
}

export async function shutdownManagedModels() {
  await Promise.all([...managers.values()].map((manager) => manager.shutdown()))
}

process.once("exit", () => {
  for (const manager of managers.values()) manager.stopAtExit()
})

export * as ManagedLocalMoe from "./managed-local-moe"
