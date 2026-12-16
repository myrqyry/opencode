<!-- meristem-template:v1 -->
# Learnings

Project-local reusable lessons. A learning should prevent future work or error, not merely narrate what happened.

Use entries like:

## YYYY-MM-DD — Learning

**Signal / failure:**
**Mechanism:**
**Scope:**
**Evidence:**
**Recommended behavior:**
**Validation status:** observed | tested | unvalidated

## 2026-10-01 — New-layout radius overrides exist twice; the unlayered copy wins

**Signal / failure:** The new-layout shape overrides in `packages/app/src/index.css` are declared **twice** — once inside `@layer` (the `button-v2`/`icon-button-v2` block, the `text-input-v2`/`textarea-v2`/… block, and the `dialog-v2`/`menu-v2-content`/`toast-v2` block) and again as an unlayered block immediately after, under the comment *"Radius overrides are intentionally unlayered so they win over the V2 component sheets."*

**Mechanism:** An unlayered rule outranks a layered rule at equal specificity, so the second copy always applies. The two copies had **diverged**: the layered `dialog-v2`/`menu-v2-content`/`toast-v2` rule said `14px` while the unlayered one said `16px`. The `14px` is therefore **dead** — it never renders. The layered `10px` copies happen to agree with the unlayered ones, so the drift is only visible on the one rule where the values differ.

**Scope:** `packages/app/src/index.css`. Any future edit to a new-layout radius must account for both copies, or the edit appears to work and changes nothing (if made in the layered copy) or silently overrides a deliberate unlayered choice (if made in both).

**Evidence:** The layered `14px` and the unlayered `16px` cover identical selector lists; the unlayered one wins. The dead value is now annotated in place with a comment saying it never applies. CSS is not verified by `bun typecheck` — a change made only in the layered copy typechecks and builds cleanly while having no effect, so build success is not proof the change landed.

**Recommended behavior:** Treat the unlayered block as the effective one. When changing a new-layout radius, change the unlayered rule; do not "fix" the dead `14px` expecting it to take effect. The safe cleanup is to delete the entire layered tier once confirmed unused, rather than reconciling the two copies value-by-value.

**Validation status:** tested — `packages/app` `bun run build` passes and the built CSS emits all ten `--v2-shape-*` tokens with zero unresolved `var()` references, so no control loses its computed radius.

## 2026-12-16 — Verify Zen free-model eligibility with an actual released OpenCode client

**Signal / failure:** OpenCode free models such as `opencode/hy4-flash-free` returned HTTP 429 `FreeUsageLimitError` in the running Meristem development fork, despite no recent free-model usage. A bare HTTP request also failed, but that alone does not prove an exhausted allowance.

**Mechanism:** The running fork at `127.0.0.1:4196` is a 1.18.34-based codebase started directly with Bun, reporting `version: local` and sending `User-Agent: opencode/local` from `packages/opencode/src/session/llm/request.ts`. OpenCode restricts free-model inference to recognized OpenCode clients. The exact rejected header or protocol difference is **not isolated**; a manually supplied release-style User-Agent on an otherwise raw HTTP request also returned 429. OpenCode V2 changes client/server API and plugin contracts, so replacing the backend without compatibility work is unsafe.

**Scope:** `opencode-upstream` Meristem development runtime and OpenCode's own Zen/Console free models. Do not conflate with the separately tested Kilo or OpenRouter free providers.

**Evidence:** On yuzu-mint, `opencode/hy4-flash-free` returned the upstream free-limit error through the running fork, including in fresh scratch sessions. A clean, isolated, official `@opencode/cli@2.5.1` installation on the **same computer**, using the **same existing OpenCode account credential** and **same model**, completed `opencode --standalone run --model opencode/hy4-flash-free` with `FREE_OK` and then used its `read` tool on `/tmp/ocode-free-probe/probe.txt`, returning `ORCHID_7391`. Neither test used a paid model. The official v2 control kept its data/config/cache under `/tmp/opencode-zen-control-dec16` and did not change the running fork. OpenCode's migration guide documents incompatible V1/V2 APIs: https://opencode.ai/docs/migrate-v1/ .

**Recommended behavior:** Reproduce using the actual authenticated CLI, not raw `curl` or an arbitrary User-Agent. Do not diagnose account exhaustion from this 429, overwrite the saved credentials, or quietly route to a paid provider. To restore free Zen models **inside the customized fork**, evaluate a supported V2-backend migration with explicit preservation of Meristem UI/runtime features and API compatibility tests; do not spoof release identity as a substitute for a verified compatible client. Keep the current `:4196` runtime untouched until that migration passes integration verification.

**Validation status:** tested — released V2 CLI generation and file-read tool call passed; current V1 development fork failed. Working free-model integration in the customized fork is **not** yet validated.

## 2026-12-16 — Free Zen tool calls verified through the Meristem compatibility server

**Scope**  The V1 session service delegates one model step to the embedded OpenCode 2.5.1 SDK for unaliased, zero-priced OpenCode `-free` models on the standard OpenAI-compatible inference endpoint. The fork retains permissions, tool execution, durable history and continuation. Keep the parent catalog available because new models can be absent from the SDK snapshot.

**Failure handling**  A typed OpenCode `FreeUsageLimitError` ends the turn and reports the supplied delay. Ordinary transient rate limits retain their retry behavior. A 429 alone cannot establish its cause. Automatic titles use the selected free model by default. Explicit title and small-model choices still take precedence.

**Verification**  The running compatibility server completed real `read` calls and returned independent random file markers on `opencode/hy4-flash-free` and `opencode/deepseek-v4.1-flash-free`. Each assistant step reported zero cost. Ten catalog entries passed an offline request-construction check. Only the two named models were exercised live. For regressions, check the embedded adapter, provider selection and session retry suites, then verify a file read through the same server used by the desktop app.
