# dsh-web-gemini-enterprise

Use your Gemini Enterprise seat as a native [DeepSeek Harness](https://github.com/deepseek-ai/dsh) provider in `dsh-web`. Runs an in-process Cordis `LlmAdapter` with no GCP API key, Vertex billing, sidecar proxy, browser extension, or `ego-browser`.

## How it works

```mermaid
flowchart LR
  DSH["DSH Agent Loop<br/>ctx.llm.stream() · tools · UI"] -->|turns| P["dsh-web-gemini-enterprise<br/>protocol · index · wire · CDP refresh"]
  P -->|chunks + grounding| DSH
  P -->|SAPISIDHASH HTTPS| GE["Gemini Enterprise<br/>widgetCreateSession · widgetStreamAssist"]
  GE -->|SSE stream| P
```

- **Prompt tool protocol.** `lib/protocol.js` encodes DSH messages and tool schemas so Gemini emits `<tool_call>` blocks executed by DSH's own tool runner and sandbox.
- **Session reuse & auto-compaction.** `lib/index.js` creates a Google session on turn 1, sends only deltas afterward, and auto-summarizes into a fresh Google session at `compactThreshold` (default `0.3`, or on demand via `/gecompact`).
- **Widget API & native Google Search.** `lib/wire.js` posts to `discoveryengine.clients6.google.com` with `SAPISIDHASH`. `webSearch: true` (default) enables `toolsSpec.webGroundingSpec` and renders sources in DSH `DisclosureRow` and `WebBlock` cards.
- **Embedded Chromium login & 2-tier cookie refresh.** Sign in inside Settings (`/geweb`) over raw CDP using Node's built-in `WebSocket` (0 MB browser RAM at rest), or paste a DevTools cURL command in the backup dropdown. HTTP `RotateCookies` runs every 25 minutes, with on-demand headless Chromium fallback on `401 AUTH`.
- **Multimodal & portal models.** Uploads DSH image blocks into the Google session and populates DSH's model picker from the tenant portal.

## Quick start

Requires Node 22+, `dsh` with a `web` profile, and a Chromium/Chrome binary (optional if using cURL backup).

```sh
# Install from GitHub Releases
dsh plugin --profile web add ./dsh-web-gemini-enterprise-<version>.tgz

# Or build from source
git clone https://github.com/GKXLGamer/dsh-web-gemini-enterprise.git
cd dsh-web-gemini-enterprise && npm install && npm pack
dsh plugin --profile web add ./dsh-web-gemini-enterprise-<version>.tgz
```

Then run `/geweb` in any DSH chat (or open **More → Settings → Gemini Enterprise Web**), enter your portal URL (`https://<your-portal-host>/u/0/home/cid/<config-id>`), and sign in. Your `HttpOnly` cookies and `AIza` API key save directly to the host's `0600` credential store.

See [INSTALLATION.md](./INSTALLATION.md) for OS Chromium install commands, cURL backup steps, `cordis.patch.yml` options, cookie refresh details, limits, and troubleshooting.

## Development

See [CONTRIBUTING.md](./CONTRIBUTING.md) for module layout, tests, formatting, and DSH hot-reload.

## License

[MIT](./LICENSE)
