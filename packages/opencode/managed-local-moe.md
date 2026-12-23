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
        "headerTimeout": 1800000,
        "chunkTimeout": 300000
      },
      "models": {
        "lfm25-24b-a2b": {
          "name": "LFM2.5 24B-A2B (local)",
          "limit": { "context": 8192, "output": 1024 }
        },
        "qwen3-coder-next-80b-a3b": {
          "name": "Qwen3 Coder Next 80B-A3B (local)",
          "limit": { "context": 8192, "output": 1024 }
        },
        "qwen4-35b-a3b": {
          "name": "Qwen4 35B-A3B (local; needs 36 GB free RAM)",
          "limit": { "context": 8192, "output": 1024 }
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
The 8192-token context is a configured maximum, not a performance
promise for long prompts; full coding-tool usage and longer-context
quality have not been qualified by the short smoke tests.
