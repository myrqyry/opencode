# Managed local MoE models

The `local-moe` provider exposes local GGUF models in the normal model
picker, without a manually started inference service. Configure it in
the active OpenCode config and choose a model. The first chat request
starts the appropriate native llama-server, waits for its authenticated
model catalog, and sends the request through the existing OpenAI-compatible
SDK. Model selection itself does not allocate memory.

Example provider entry (replace the absolute paths with the installed
runtime and original model storage locations):

```json
{
  "provider": {
    "local-moe": {
      "name": "Local MoE",
      "npm": "@ai-sdk/openai-compatible",
      "options": {
        "baseURL": "http://127.0.0.1:1/v1",
        "apiKey": "local-managed",
        "runtimeDir": "/absolute/siphon/bin",
        "qwenRuntimeDir": "/absolute/qwen4-compatible/llama-bin",
        "modelRoot": "/absolute/model/storage",
        "lfmCpuExperts": true,
        "headerTimeout": 1800000,
        "chunkTimeout": 300000
      },
      "models": {
        "lfm25-24b-a2b": {
          "name": "LFM2.5 24B-A2B (local)",
          "limit": { "context": 24576, "output": 1024 }
        },
        "qwen3-coder-next-80b-a3b": {
          "name": "Qwen3 Coder Next 80B-A3B (local)",
          "limit": { "context": 24576, "output": 1024 }
        },
        "qwen4-35b-a3b": {
          "name": "Qwen4 35B-A3B (local; needs 36 GB free RAM)",
          "limit": { "context": 24576, "output": 1024 }
        }
      }
    }
  }
}
```

The loopback port 1 in this example is a special non-server SDK
endpoint intercepted by the provider; it is never used to connect to
a service. The provider only accepts the three explicit model IDs,
checks local file sizes, launches a private loopback port with a
random key file, and holds the process lease until its response
stream ends or is cancelled. Selecting another local model retires
the previous owned process before allocating the next model. The
server exits after two minutes idle; Linux parent-death protection
also retires the child if OpenCode exits abruptly. No model
downloads, credential forwarding to remote services or cloud fallback.

On Linux the memory gate requires a single NVIDIA GPU and checks
available RAM, GPU memory and system memory pressure during startup
and inference. Resource-pressure failures are explicit chat errors,
not a substitute response. The 80B profile uses the measured
2304 MiB GPU and 4096 MiB pinned-RAM expert caches. LFM uses a
smaller 1536 MiB GPU and 2048 MiB host cache with native streaming.
Qwen4 uses a tokenizer- and architecture-compatible newer llama.cpp
build, not the earlier Siphon binary; the larger CPU-resident weights
require at least 36000 MiB available host RAM before launch.
Qwen4's end-to-end generation is not yet qualified: at lower current
headroom its load reached the memory-pressure limit. Do not disable
the resource checks to force it to load.

The actual OpenCode provider/SDK streamed real response text with
the original 24B and 80B GGUFs on the RTX 2070 SUPER and switched
between the owned native servers without leaving one running.
The original 8192-token context was insufficient for the normal coding
session: a new one-line request immediately overflowed and started an
automatic compaction that had no conversation history to reduce.

### December 28: normal session path and context budget

The configured and native context is 24576 tokens. Managed models retain
project and user instructions, the core editing tools, and the stable
Meristem skill entry. Other skills are discoverable through `skill` with
`query`; optional tools (including connected MCP tools) through
`local_tool` search, describe, then call. Discovery is metadata-only;
original tool permission checks still apply, and a first-turn context
overflow is surfaced rather than silently attempting compaction. Other
providers keep their normal prompt and tool catalogs. The compact stable
prefix allows native prompt cache reuse in the same session.

On this 61 GiB RAM / 8 GiB RTX 2070 SUPER host, `lfmCpuExperts: true`
selects the independently qualified RAM-resident 24B profile: 24 GiB
available host RAM required, 8 CPU threads, 512/256 prompt batches.
Set it false for the previous disk-streamed expert-cache profile if
RAM headroom is inadequate. Both paths retain the memory-pressure guard.
LFM reasoning is parsed separately rather than leaking `</think>` into
answer text. The 80B SSD profile and 35B RAM profile are not newly
qualified at the enlarged context.

Real isolated OpenCode session with the existing local GGUFs and actual
configured global instructions: 10,666-token request completed in 73 s
(RAM experts); the former SSD expert path produced no text after over
150 s on a comparable request and was stopped. The subsequent 10,640-token
request completed in 60 s before stabilizing skill discovery. After the
stable index and reasoning fix, the model read the isolated fixture
through the genuine OpenCode `read` tool after a one-time fixture-only
permission, and returned the correct `MOE_READ_7391` with separate
reasoning. The tool continuation reused 10,074 cached prompt tokens,
processed 518 fresh tokens, and completed about six seconds after the
read. A separate next turn returned `5` in 4.03 seconds, with 10,332
cached and 276 fresh input tokens. The active OpenCode local provider
config was backed up, updated only in its local-moe entry, and the
idle 4196 backend restarted; all three 24576-token entries were verified
in the live provider catalog. The RAM-expert profile is selected for LFM.
Cold-start latency remains substantial; the 80B and 35B models are not
qualified by these 24B results. All 34 focused tests and package typecheck
passed. No unrelated work was staged or pushed.
