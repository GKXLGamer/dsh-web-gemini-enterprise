# dsh-web-gemini-enterprise

Use your Gemini Enterprise seat as a native [DeepSeek Harness](https://github.com/deepseek-ai/dsh) provider in `dsh-web`. The plugin runs an `LlmAdapter` inside the DSH process. It needs no GCP API key, no Vertex billing, no sidecar proxy, no browser extension, and no `ego-browser` plugin.

Read [INSTALLATION.md](./INSTALLATION.md) for OS dependency commands, `cordis.patch.yml` options, cookie refresh settings, limits, and troubleshooting.

## How it works

![How dsh-web-gemini-enterprise works](./assets/how-it-works.svg)

1. **Prompt tool protocol.** `lib/protocol.js` writes DSH messages and tool schemas in the user's voice so Gemini emits `<tool_call>{"name":...,"arguments":{...}}</tool_call>` blocks. DSH runs each block as a real tool call with its own approvals and sandbox, then sends results back as `<tool_result>` blocks.
2. **Session reuse.** `lib/index.js` creates a Google session on the first turn with the full system prompt and tool list. Later turns send only the new messages into that session. The session persists across compaction, failed turns, and `dsh-web` restarts.
3. **Widget API and grounding.** `lib/wire.js` posts to `discoveryengine.clients6.google.com` with a `SAPISIDHASH` header computed from your portal URL. Thoughts, `functionCall` steps, and `textGroundingMetadata` stream into the DSH reasoning panel.
4. **Embedded Chromium login and cookie refresh.** `lib/live-browser.js`, `lib/browser-refresh.js`, and `lib/client.js` embed an interactive Chromium view inside Settings and under `/geweb` over raw Chrome DevTools Protocol using Node's built-in `WebSocket`. Signing in saves your `HttpOnly` cookies, API key, and portal URL on the host. Chromium exits when you close Settings, leaving 0 MB of browser RAM at rest.

## What it supports

- **In-process adapter.** Runs as a Cordis `LlmAdapter` with your browser session cookies. `@deepseek-ai/schemastery` is the only runtime npm dependency.
- **Embedded Chromium login.** Talks to Chromium or Chrome over raw CDP without `ego-browser` or userscripts. Enter your portal URL, sign in inside Settings, and the host writes secrets to the DSH `0600` credential store.
- **Collapsible cURL backup.** Open the backup dropdown below the browser to paste a DevTools Copy as cURL (bash) command or edit the API key, cookie, and portal URL fields.
- **Full DSH tool calling.** Runs shell, file, browser, MCP, `ask_user_question`, and sandbox escalation prompts through a `<tool_call>` parser.
- **Native Google Search.** `webSearch: true` is on by default. It sends `toolsSpec.webGroundingSpec` without enterprise datastores and displays sources in DSH `DisclosureRow` and `WebBlock` cards with claim-mapped snippets.
- **Two-tier cookie refresh.** Runs HTTP `RotateCookies` every 25 minutes. If HTTP rotation returns `401 AUTH`, the plugin launches headless Chromium on demand to refresh cookies and then exits.
- **Multimodal and portal sync.** Uploads DSH image blocks into the Google session, supports image and video generation when `generation: true`, loads the tenant's model picker, and reuses Gemini Enterprise session titles.

## Quick start

You need Node 22 or newer, DeepSeek Harness with a `web` profile, and a Chromium or Chrome binary. The plugin detects Chromium from system paths or the Playwright cache.

### 1. Install Chromium

Pick one command for your operating system:

```sh
# Ubuntu or Debian (system Chromium)
sudo apt-get update && sudo apt-get install -y chromium-browser

# Headless Linux or ARM64 (Playwright Chromium, avoids snap)
npx playwright install chromium

# macOS (Homebrew)
brew install --cask google-chrome
```

If Chromium is in a custom location, set `CHROMIUM_PATH=/path/to/chrome` or set `chromiumPath` in `cordis.patch.yml`.

### 2. Install the plugin

Download `dsh-web-gemini-enterprise-<version>.tgz` from [GitHub Releases](https://github.com/GKXLGamer/dsh-web-gemini-enterprise/releases) and install it:

```sh
dsh plugin --profile web add ./dsh-web-gemini-enterprise-<version>.tgz
```

Or build from source:

```sh
git clone https://github.com/GKXLGamer/dsh-web-gemini-enterprise.git
cd dsh-web-gemini-enterprise
npm install
npm pack
dsh plugin --profile web add ./dsh-web-gemini-enterprise-<version>.tgz
```

## How to log in and obtain cookies

The plugin needs three values from a signed-in Gemini Enterprise session:

- Your portal URL in the form `https://<your-portal-host>/u/N/home/cid/<config-id>`.
- Your API key starting with `AIza`.
- Your Google session cookies, including the `HttpOnly` cookies `HSID`, `SSID`, `SAPISID`, and `__Secure-1PSID`.

### Option A: embedded browser in Settings

1. Run `/geweb` in any DSH chat, or open More, then Settings, then Gemini Enterprise Web.
2. Enter your Gemini Enterprise portal URL in the address bar and click Open.
3. Sign in inside the embedded browser and open a chat.
4. The host saves your `HttpOnly` cookies, API key, and portal URL to the DSH `0600` credential store. If the API key has not appeared yet, send one short message in the chat.

### Option B: DevTools Copy as cURL (bash) backup

1. Open your Gemini Enterprise portal in Chrome or Edge, press F12, and open the Network tab.
2. Filter by `discoveryengine` and send one short message in the chat.
3. Right-click any `discoveryengine.clients6.google.com` request, such as `widgetStreamAssist`, open Copy, and choose Copy as cURL (bash).
4. In Settings under Gemini Enterprise Web, expand the backup dropdown and paste the command into the import box. The plugin parses the API key, full `Cookie` header, and portal URL, then saves them.

### Option C: manual fields

Inside the backup dropdown, paste the API key, cookie, and portal URL into their separate fields and click Save.

## Development

Read [CONTRIBUTING.md](./CONTRIBUTING.md) for the file layout, test commands, pre-commit hooks, and the DSH hot-reload workflow.

## License

[MIT](./LICENSE)
