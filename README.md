# dsh-web-gemini-enterprise

Use your **Gemini Enterprise** seat as a native [DeepSeek Harness](https://github.com/deepseek-ai/dsh) (`dsh-web`) LLM provider with full tool calling, native Google Search grounding, an embedded browser login right inside Settings, and automatic session cookie refresh.

It registers a DSH `LlmAdapter` directly inside the DSH process — no GCP API key, no Vertex billing, no sidecar proxy, no browser extensions, and no `ego-browser` dependency.

> [!NOTE]
> For full setup instructions (all OS dependency commands, `cordis.patch.yml` options, two-tier cookie refresh, limits, and troubleshooting), see [INSTALLATION.md](./INSTALLATION.md).

## How it works

![How dsh-web-gemini-enterprise works](./assets/how-it-works.svg)

1. **Prompt-based tool protocol (`lib/protocol.js`).** DSH messages and tool schemas are framed in the user's voice so Gemini emits `<tool_call>{"name":…,"arguments":{…}}</tool_call>` blocks. Each block becomes a real DSH tool call with normal approvals and sandboxing; results return as `<tool_result>` blocks.
2. **Persistent session reuse (`lib/index.js`).** The first turn creates a Google session with the full system prompt and tools. Follow-up turns send only the new messages into the same session, surviving compaction, failed turns, and `dsh-web` restarts.
3. **Direct widget API & grounding (`lib/wire.js`).** Requests hit `discoveryengine.clients6.google.com` with per-request `SAPISIDHASH` auth derived from your configured portal URL. Thoughts, `functionCall` steps, and `textGroundingMetadata` (`references[]` + `segments[]`) stream live into DSH's reasoning panel.
4. **Embedded Chromium login & 2-tier cookie refresh (`lib/live-browser.js`, `lib/browser-refresh.js`, `lib/client.js`).** **Settings → Gemini Enterprise Web** (or `/geweb` in chat) embeds an interactive Chromium viewport directly over raw CDP using Node's built-in `WebSocket`. Signing in normally auto-captures and saves your `HttpOnly` cookies, API key, and Portal URL on the host, then closes Chromium when you leave Settings (0 MB RAM at rest).

## Features

- **Zero sidecar, zero Vertex billing:** Runs in-process as a native Cordis `LlmAdapter` using your browser session cookies; only runtime npm dependency is `@deepseek-ai/schemastery`.
- **Built-in browser login in Settings (`/geweb`):** Talks directly to Chromium/Chrome over raw CDP (no `ego-browser` or userscripts required). Enter your own portal URL, log in normally inside Settings, and credentials save straight into DSH's `0600` credential store.
- **Collapsible cURL (bash) backup:** Expand the dropdown below the embedded browser to paste a DevTools **Copy as cURL (bash)** command or edit API key, Cookie, and Portal URL individually.
- **Full DSH tool calling:** Supports shell, file, browser, MCP, `ask_user_question`, and sandbox escalation prompts through a resilient `<tool_call>` parser.
- **Native Google Search grounding:** `webSearch: true` (default) sends `toolsSpec.webGroundingSpec` without pulling in enterprise datastores, rendering expandable native DSH `DisclosureRow` + `WebBlock` source cards with claim-mapped snippets.
- **Two-tier automatic cookie refresh:** Background HTTP `RotateCookies` every 25 minutes (0 MB browser RAM at rest), falling back to on-demand headless Chromium over raw CDP if HTTP rotation hits `401 AUTH`.
- **Multimodal & portal integration:** Uploads DSH image blocks into the Google session, supports optional image/video generation (`generation: true`), reads the tenant's live model picker, and reuses Gemini Enterprise's own session titles.

## Quick start (copy-paste install)

Requirements: Node `>= 20.3`, DeepSeek Harness (`dsh`) with a `web` profile, and a Chromium/Chrome binary (auto-detected from system paths or Playwright cache — no `ego-browser` needed).

### 1. Install Chromium (pick one)

```sh
# Ubuntu / Debian (system Chromium)
sudo apt-get update && sudo apt-get install -y chromium-browser

# OR: Install Chromium via Playwright (works on headless Linux / ARM64 without snap)
npx playwright install chromium

# macOS (Homebrew)
brew install --cask google-chrome
```

> If Chromium is installed in a custom path, set `CHROMIUM_PATH=/path/to/chrome` or `chromiumPath` in `cordis.patch.yml`.

### 2. Clone, pack, and install into DSH

```sh
git clone https://github.com/GKXLGamer/dsh-web-gemini-enterprise.git
cd dsh-web-gemini-enterprise
npm install
npm pack
dsh plugin --profile web add ./dsh-web-gemini-enterprise-*.tgz
```

## How to log in & obtain cookies

The plugin needs three values from your signed-in Gemini Enterprise session: your **Portal URL** (`https://<your-portal-host>/u/N/home/cid/<config-id>`), your **API key** (`AIza…`), and your **Google session cookies** (including `HttpOnly` cookies `HSID`, `SSID`, `SAPISID`, and `__Secure-1PSID`).

### Option A — Embedded Browser in Settings (recommended)

1. Type `/geweb` in any DSH chat (or open **More → Settings → Gemini Enterprise Web**).
2. Enter your Gemini Enterprise **Portal URL** in the browser address bar and click **Open**.
3. Sign in normally inside the embedded browser and open a chat (`…/u/N/home/cid/…`).
4. Your `HttpOnly` cookies, API key, and Portal URL are captured and saved automatically into DSH's `0600` credential store (if the API key badge hasn't appeared yet, send one short message in the chat).

### Option B — Backup dropdown: DevTools `Copy as cURL (bash)`

1. Open your Gemini Enterprise portal in Chrome/Edge and press **F12** → **Network** tab.
2. Filter by `discoveryengine` and send any short message in the chat.
3. Right-click any `discoveryengine.clients6.google.com` request (such as `widgetStreamAssist`) → **Copy → Copy as cURL (bash)**.
4. In **Settings → Gemini Enterprise Web**, expand **Backup: Copy as cURL (bash) & manual settings** and paste into the import box — it parses the API key, full `Cookie` header (including `HttpOnly`), and Portal URL and auto-saves.

### Option C — Manual fields

Inside the same **Backup** dropdown, paste **API key**, **Cookie**, and **Portal URL** individually and click **Save**.

See [INSTALLATION.md](./INSTALLATION.md) for default model config, `cordis.patch.yml` options, cookie refresh tuning, and troubleshooting.

## Development

See [CONTRIBUTING.md](./CONTRIBUTING.md) for architecture, running tests (`npm run check`), pre-commit hooks, and the DSH hot-reload workflow.

## License

[MIT](./LICENSE)
