import { For, Show, createResource, onCleanup, onMount, type Accessor } from "solid-js"
import { createStore } from "solid-js/store"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { DialogBody, DialogHeader, DialogTitle, DialogV2 } from "@opencode-ai/ui/v2/dialog-v2"
import { ButtonV2 } from "@opencode-ai/ui/v2/button-v2"
import { useLanguage } from "@/context/language"
import { useServerSDK } from "@/context/server-sdk"
import { authTokenFromCredentials } from "@/utils/server"

const endpoint = "/internal/antigravity"
type Models = { current: string; choices: { id: string; name: string }[] }
type Result = { token?: string; text?: string; stopped?: string; error?: string; models?: Models }

export function useAntigravityLauncher(target: Accessor<{ url: string; directory: string }>) {
  const dialog = useDialog()
  const serverSDK = useServerSDK()
  const headers = () => {
    const http = serverSDK().server.http
    return http.password
      ? { authorization: `Basic ${authTokenFromCredentials({ username: http.username, password: http.password })}` }
      : undefined
  }
  const sameOrigin = () =>
    typeof window !== "undefined" && new URL(target().url, window.location.href).origin === window.location.origin
  const [enabled] = createResource(sameOrigin, async () => {
    const response = await fetch(endpoint, {
      cache: "no-store",
      redirect: "error",
      mode: "same-origin",
      headers: headers(),
    }).catch(() => undefined)
    return !!response?.ok && response.headers.get("content-type")?.startsWith("application/json")
  })
  return () =>
    sameOrigin() && enabled()
      ? () => {
          if (!sameOrigin()) return
          const directory = target().directory
          const auth = headers()
          dialog.show(() => <AntigravityDialog directory={directory} headers={auth} />)
        }
      : undefined
}

async function call(
  data: Record<string, string>,
  headers?: Record<string, string>,
  signal?: AbortSignal,
): Promise<Result> {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    mode: "same-origin",
    cache: "no-store",
    redirect: "error",
    body: JSON.stringify(data),
    signal,
  })
  return response.headers.get("content-type")?.startsWith("application/json")
    ? await response.json()
    : { error: "failed" }
}

export function AntigravityDialog(props: { directory: string; headers?: Record<string, string> }) {
  const language = useLanguage()
  const [state, setState] = createStore({
    text: "",
    token: "",
    busy: false,
    models: undefined as Models | undefined,
    error: "",
    turns: [] as { prompt: string; reply: string }[],
  })
  let controller: AbortController | undefined
  function release() {
    controller?.abort()
    if (state.token) void call({ action: "close", token: state.token }, props.headers).catch(() => undefined)
  }
  onCleanup(release)

  async function withRequest(work: (signal: AbortSignal) => Promise<void>) {
    if (state.busy) return
    const signal = (controller = new AbortController()).signal
    setState({ busy: true, error: "" })
    try {
      await work(signal)
    } catch {
      if (!signal.aborted) setState("error", "failed")
    } finally {
      if (!signal.aborted) setState("busy", false)
    }
  }

  async function open(signal: AbortSignal) {
    if (state.token) return true
    const opened = await call({ action: "open", directory: props.directory }, props.headers, signal)
    if (signal.aborted) return false
    if (!opened.token) {
      setState("error", opened.error ?? "failed")
      return false
    }
    setState({ token: opened.token, models: opened.models })
    return true
  }

  function handleResult(result: Result) {
    if (!result.error) {
      setState("models", result.models)
      return true
    }
    setState("error", result.error)
    if (result.error !== "busy" && result.error !== "unknownModel") setState({ token: "", models: undefined })
    return false
  }

  onMount(
    () =>
      void withRequest(async (signal) => {
        await open(signal)
      }),
  )

  async function choose(model: string) {
    await withRequest(async (signal) => {
      if (!state.token) return
      const result = await call({ action: "model", token: state.token, model }, props.headers, signal)
      if (!signal.aborted) handleResult(result)
    })
  }

  async function send() {
    const text = state.text.trim()
    if (!text) return
    await withRequest(async (signal) => {
      if (!(await open(signal))) return
      const result = await call({ action: "prompt", token: state.token, text }, props.headers, signal)
      if (signal.aborted || !handleResult(result)) return
      setState("turns", (turns) => [
        ...turns,
        { prompt: text, reply: result.text || language.t("antigravity.noReply") },
      ])
      setState("text", "")
    })
  }

  const errorLabel = () => {
    if (state.error === "signIn") return language.t("antigravity.signIn")
    if (state.error === "busy") return language.t("antigravity.busy")
    if (state.error === "closed") return language.t("antigravity.closed")
    if (state.error === "unknownModel") return language.t("antigravity.modelUnavailable")
    if (state.error === "timeout") return language.t("antigravity.timeout")
    return language.t("antigravity.failed")
  }

  return (
    <DialogV2 fit size="large">
      <DialogHeader>
        <DialogTitle>{language.t("antigravity.title")}</DialogTitle>
      </DialogHeader>
      <DialogBody class="flex flex-col gap-3 px-4 pb-4">
        <p class="text-v2-text-text-muted">{language.t("antigravity.description")}</p>
        <p class="break-all text-v2-text-text-muted">{props.directory}</p>
        <Show when={state.models} keyed>
          {(models) => (
            <label class="flex flex-col gap-1">
              <span>{language.t("antigravity.model")}</span>
              <select
                class="w-full rounded-md border border-v2-border-border-muted bg-v2-background-bg-base p-2"
                disabled={state.busy}
                onChange={(event) => {
                  const selected = event.currentTarget.value
                  event.currentTarget.value = models.current
                  void choose(selected)
                }}
              >
                <For each={models.choices}>
                  {(choice) => (
                    <option value={choice.id} selected={choice.id === models.current}>
                      {choice.name}
                    </option>
                  )}
                </For>
              </select>
            </label>
          )}
        </Show>
        <div role="log" aria-live="polite" class="max-h-[40vh] overflow-y-auto break-words whitespace-pre-wrap">
          <For each={state.turns}>
            {(turn) => (
              <div class="mb-3">
                <p class="font-semibold">{turn.prompt}</p>
                <p>{turn.reply}</p>
              </div>
            )}
          </For>
        </div>
        <Show when={state.error}>
          <p role="alert">{errorLabel()}</p>
        </Show>
        <form
          class="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            void send()
          }}
        >
          <textarea
            class="min-h-24 w-full rounded-md border border-v2-border-border-muted bg-v2-background-bg-base p-2"
            aria-label={language.t("antigravity.prompt")}
            placeholder={language.t("antigravity.prompt")}
            maxlength={12000}
            value={state.text}
            disabled={state.busy}
            onInput={(event) => setState("text", event.currentTarget.value)}
          />
          <div class="flex items-center gap-2">
            <ButtonV2 type="submit" disabled={state.busy || !state.text.trim()}>
              {language.t("prompt.action.send")}
            </ButtonV2>
            <Show when={state.busy}>
              <ButtonV2
                type="button"
                onClick={() => {
                  release()
                  setState({ token: "", models: undefined, busy: false })
                }}
              >
                {language.t("prompt.action.stop")}
              </ButtonV2>
              <span role="status">{language.t("antigravity.waiting")}</span>
            </Show>
          </div>
        </form>
      </DialogBody>
    </DialogV2>
  )
}
