# Antigravity Web UI preview

In the V2 Web UI, open the model picker and choose **Antigravity agent**. The entry opens a separate conversation in the current workspace; it does not select a model, alter the OpenCode draft, or send OpenCode history and tools to Antigravity. The conversation is retained while the dialog is open and the agent is connected. OpenCode displays text once a turn finishes. The Antigravity dialog has a model selector populated by the current ACP session. It does not import history or expose Antigravity’s other controls.

The Web UI and backend must be served from the same origin. Before launching the backend, configure:

- `OPENCODE_ANTIGRAVITY_CLI`: the absolute path from `command -v agy` on the backend host.
- `OPENCODE_ANTIGRAVITY_PROFILE`: an absolute path to a private directory dedicated to this Antigravity integration. Do not point at a CLI profile with broad standing grants.

Instead of the environment variables, the global OpenCode config directory can contain a private `antigravity-web.json` file with absolute `binary` and `profile` paths. The backend reads it at startup. Do not put this file in a project or commit it.

For passwordless access, open the existing server on the desktop using `http://127.0.0.1:<port>` or `http://localhost:<port>`. OpenCode checks the direct socket peer, Host, and browser Origin; LAN addresses and forwarded requests cannot use the agent without authentication. Existing non-agent routes are unaffected. To make Antigravity available to remote clients, configure `OPENCODE_SERVER_PASSWORD` and serve the Web UI over HTTPS.

Build the local `packages/app` with `bun run build` and serve it from the fork's backend using `OPENCODE_WEB_UI_DIR`. The entry remains hidden when the integration is disabled or when connected to a different server origin. If prompted to authenticate in Antigravity, use the official CLI on the backend host:

```sh
agy acp --gemini-dir "$OPENCODE_ANTIGRAVITY_PROFILE" --login
```

OpenCode starts the unmodified `agy acp --sandbox`, passes no OpenCode provider keys, and declines permission requests that reach the ACP client. The CLI may still apply its own trusted rules and customizations. Closing the dialog or stopping a turn releases the worker; idle sessions also expire. There is one agent session per backend instance.
