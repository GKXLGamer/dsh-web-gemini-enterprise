# dsh-web-gemini-enterprise

Use your **Gemini Enterprise** seat as a native [DeepSeek Harness](https://github.com/deepseek-ai/dsh) (`dsh-web`) LLM provider with full tool calling, native Google Search grounding, and automatic session cookie refresh.

It registers a DSH `LlmAdapter` directly inside the DSH process — no GCP API key, no Vertex billing, no sidecar proxy, and no Python.

> [!NOTE]
> For full setup instructions (browser CDP sign-in, DevTools cURL/fetch backup, `cordis.patch.yml` options, two-tier cookie refresh, limits, and troubleshooting), see [INSTALLATION.md](./INSTALLATION.md).

## How it works

![How dsh-web-gemini-enterprise works](./assets/how-it-works.svg)

1. **Prompt-based tool protocol (`lib/protocol.js`).** DSH messages and tool schemas are framed in the user's voice so Gemini emits `<tool_call>{"name":…,"arguments":{…}}</tool_call>` blocks. Each block becomes a real DSH tool call with normal approvals and sandboxing; results return as `<tool_result>` blocks.
2. **Persistent session reuse (`lib/index.js`).** The first turn creates a Google session with the full system prompt and tools. Follow-up turns send only the new messages into the same session, surviving compaction, failed turns, and `dsh-web` restarts.
3. **Direct widget API & grounding (`lib/wire.js`).** Requests hit `discoveryengine.clients6.google.com` with per-request `SAPISIDHASH` auth. Thoughts, `functionCall` steps, and `textGroundingMetadata` (`references[]` + `segments[]`) stream live into DSH's reasoning panel.
4. **Native DSH UI & 2-tier cookie refresh (`lib/client.js`, `lib/browser-refresh.js`).** Adds a **Settings → Gemini Enterprise** page with one-paste import, renders web grounding via DSH's native `DisclosureRow` + `WebBlock`, and keeps session cookies fresh via HTTP `RotateCookies` with an on-demand headless Chromium fallback.

## Features

- **Zero sidecar, zero Vertex billing:** Runs in-process as a native Cordis `LlmAdapter` using your browser session cookies; only runtime dependency is `@deepseek-ai/schemastery`.
- **Full DSH tool calling:** Supports shell, file, browser, MCP, `ask_user_question`, and sandbox escalation prompts through a resilient `<tool_call>` parser (handles nested tags, unescaped newlines, HTML-escaped tags, and bare JSON fallback).
- **Native Google Search grounding:** `webSearch: true` (default) sends `toolsSpec.webGroundingSpec` without pulling in enterprise datastores, rendering expandable native DSH `DisclosureRow` + `WebBlock` source cards with claim-mapped snippets.
- **One-click browser sign-in (`ego-browser` + Chrome CDP):** Click **Sign in with Browser → Sync from Browser** in Settings (or `/gecookie`) to pull your portal URL, API key, and all HttpOnly Google session cookies directly over CDP — works with DSH's `ego-browser` or any local Chrome started with `--remote-debugging-port`. DevTools **Copy as cURL / fetch** and individual API key, Cookie, and Portal URL fields remain built in as backups.
- **Two-tier automatic cookie refresh:** Background HTTP `RotateCookies` every 25 minutes (0 MB browser RAM at rest), falling back to on-demand headless Chromium via raw CDP if HTTP rotation hits `401 AUTH`.
- **Multimodal & portal integration:** Uploads DSH image blocks into the Google session, supports optional image/video generation (`generation: true`), reads the tenant's live model picker, and reuses Gemini Enterprise's own session titles.

## Quick start

Requirements: DSH with a `web` profile and Node `>= 20.3`.

```sh
# 1. Pack the plugin tarball
npm pack

# 2. Install into the DSH web profile
dsh plugin --profile web add ./dsh-web-gemini-enterprise-1.0.0.tgz
```

Then open **More → Settings → Gemini Enterprise** in `dsh-web` and complete one of the login methods below.

## How to obtain cookies & log in

The plugin needs three values from your signed-in Gemini Enterprise browser session: your **Portal URL** (the full `https://<your-portal-host>/u/N/home/cid/<config-id>` address), your **API key** (`AIza…`), and your **Google session cookies** (including `HttpOnly` cookies `HSID`, `SSID`, `SAPISID`, and `__Secure-1PSID`).

### Option A — One-click Browser Sync (recommended)

1. **With DSH `ego-browser`:** Save your **Portal URL** in **Settings → Gemini Enterprise**, click **Open Portal in Browser**, sign in to your Gemini Enterprise chat in the Browser panel, then click **Sync from Browser**.
2. **With local Chrome CDP:** Start Chrome with `--remote-debugging-port=9222`, sign in to your Gemini Enterprise chat, enter `9222` (or `http://127.0.0.1:9222`) in the CDP field under **Sign in with Browser**, and click **Sync from Browser**.

Secrets are written directly into DSH's `0600` credential store on the host and never sent back to the browser UI.

### Option B — DevTools `Copy as cURL` / `Copy as fetch` (backup)

1. Open your Gemini Enterprise portal in Chrome/Edge and press **F12** → **Network** tab.
2. Filter by `discoveryengine` and send any short message in the chat.
3. Right-click any `discoveryengine.clients6.google.com` request (such as `widgetStreamAssist`) → **Copy → Copy as cURL (bash)** or **Copy as fetch**.
4. Paste the copied text into **Backup: Import from DevTools** in **Settings → Gemini Enterprise** (or in the `/gecookie` modal from chat). It parses the API key, full `Cookie` header (including `HttpOnly`), and Portal URL and saves automatically.

### Option C — Manual fields

Paste each value individually into the Settings form and click **Save**:

- **Portal URL:** Copy from your browser address bar while inside a chat (`https://<your-portal-host>/u/N/home/cid/<config-id>`).
- **API key:** Copy the `key=AIza…` query parameter from any `discoveryengine.clients6.google.com` request URL in DevTools → Network.
- **Cookie:** Copy the full `cookie:` request header value from that same request's **Headers** tab.

See [INSTALLATION.md](./INSTALLATION.md) for default model config, `cordis.patch.yml` options, cookie refresh tuning, and troubleshooting.

## Development

See [CONTRIBUTING.md](./CONTRIBUTING.md) for architecture, running tests (`npm run check`), pre-commit hooks, and the DSH hot-reload workflow.

## License

[MIT](./LICENSE)
