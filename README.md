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

## Features

- **Native web adapter & portal models.** `lib/wire.js` talks to `discoveryengine.clients6.google.com` with `SAPISIDHASH`, populates DSH's model picker from the tenant portal, and streams live thinking/reasoning into DSH.
- **Native Google Search grounding.** Enabled by default (`webSearch: true`), sending `toolsSpec.webGroundingSpec` and rendering sources as DSH `DisclosureRow` + `WebBlock` cards.
- **Native file uploads & `upload_to_gemini`.** Automatically uploads DSH image blocks and user file attachments (under `<DSH_HOME>/attachments/v1/files/`), and registers the `upload_to_gemini` tool so the model can queue workspace files (PDF, DOCX, PPTX, XLSX, RTF, CSV/TSV/text/code, images, audio, and video; up to 32 MiB) for native inspection via `file_and_coding_agent`.
- **Session reuse, post-run auto-compaction & `/gecompact`.** Creates a Google session on turn 1 and sends only deltas afterward. Auto-compaction never interrupts mid-run (tool-calling turns): it summarizes right after a final assistant reply once estimated tokens reach `compactThreshold` and starts the next turn in a fresh Google session. Run `/gecompact` in chat to compact on demand; turns arriving during an in-flight `/gecompact` wait for compaction to finish before starting (and `/gecompact` reports `BUSY` if a turn is already streaming).
- **Oversized history offloading & inline-trim fallback.** A pre-flight `maxQueryChars` guard and `PROMPT_TOO_LARGE` / `FILE_SIZE_TOO_LARGE` recovery offload older conversation history to an attached `conversation-history.txt` (capped at 1.2M chars / 400k tokens), falling back to inline trimming/truncation when upload is unavailable or rejected.
- **Embedded Chromium login & 2-tier cookie refresh.** Sign in inside Settings (`/geweb`) over raw CDP using Node's built-in `WebSocket` (0 MB browser RAM at rest), or paste a DevTools cURL command in the backup dropdown. HTTP `RotateCookies` runs every 25 minutes (`autoRotateMs`), with on-demand headless Chromium fallback on `401 AUTH` (`browserRefresh: true`).
- **Tool-call hardening, loop guard & anomaly traces.** `lib/protocol.js` uses a hybrid compact tool catalog with schema pruning, JSON normalization/repair, unclosed-tag recovery, schema-aware argument coercion, prototype-pollution key stripping, unknown-tool reminders, and simulated-turn truncation recovery. `lib/loop-guard.js` detects 3x identical tool-call repeats and 2-step alternating cycles and injects a loop-breaker note. `lib/trace.js` writes secret-scrubbed atomic JSON traces to `~/.dsh/gemini-enterprise-web/traces/` with ring-buffer pruning.

## Quick start

Requires Node 22+, `dsh` with a `web` profile, and a Chromium/Chrome binary (optional if using the cURL backup).

```sh
# Install from GitHub Releases
dsh plugin --profile web add ./dsh-web-gemini-enterprise-<version>.tgz

# Or build from source
git clone https://github.com/GKXLGamer/dsh-web-gemini-enterprise.git
cd dsh-web-gemini-enterprise && npm install && npm pack
dsh plugin --profile web add ./dsh-web-gemini-enterprise-<version>.tgz
```

Then run `/geweb` in any DSH chat (or open **More → Settings → Gemini Enterprise Web**), enter your portal URL (`https://<your-portal-host>/u/0/home/cid/<config-id>`), and sign in. Your `HttpOnly` cookies and `AIza` API key save directly to the host's `0600` credential store.

## Configuration

Volatile settings can be edited live in **Settings → Gemini Enterprise Web** (`/geweb`); all options can be set under `config` in your profile's `cordis.patch.yml`:

| Option             | Default                           | Volatile | Description                                                                                                      |
| ------------------ | --------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------- |
| `apiKeyEnv`        | `'GEMINI_ENTERPRISE_WEB_API_KEY'` | Yes      | Credential store key (and env fallback) for the `AIza` API key.                                                  |
| `cookieEnv`        | `'GEMINI_ENTERPRISE_WEB_COOKIE'`  | Yes      | Credential store key (and env fallback) for the `Cookie` header.                                                 |
| `portalUrl`        | `''`                              | Yes      | Full Gemini Enterprise portal URL (`https://<host>/u/0/home/cid/<config-id>`).                                   |
| `webSearch`        | `true`                            | Yes      | Enable native Google Search grounding (`toolsSpec.webGroundingSpec`).                                            |
| `compactThreshold` | `0.3`                             | Yes      | Post-run auto-compaction trigger: `(0, 1]` ratio of `contextWindow`, `> 1` exact token cap, or `0` to disable.   |
| `providerId`       | `'gemini-enterprise-web'`         | No       | Provider ID registered with DSH `ctx.llm`.                                                                       |
| `timeZone`         | `''` (system TZ)                  | No       | IANA time zone sent to the widget API; defaults to the host's resolved time zone.                                |
| `contextWindow`    | `1048576`                         | No       | Context window size (tokens) reported to DSH and used for ratio-based `compactThreshold`.                        |
| `maxQueryChars`    | `600000`                          | No       | Single-request prompt character budget before compacting, offloading to `conversation-history.txt`, or trimming. |
| `requestTimeoutMs` | `300000`                          | No       | Per-request timeout in milliseconds (5 minutes).                                                                 |
| `autoRotateMs`     | `1500000`                         | No       | Background HTTP `RotateCookies` interval in ms (25 minutes; `0` disables).                                       |
| `browserRefresh`   | `true`                            | No       | Enable on-demand headless Chromium fallback when `RotateCookies` fails with `401 AUTH`.                          |
| `chromiumPath`     | `''`                              | No       | Explicit Chromium/Chrome executable path (otherwise auto-detected).                                              |
| `traceMode`        | `'anomalies'`                     | No       | Trace capture mode: `'off'`, `'anomalies'`, or `'all'`.                                                          |
| `traceMaxFiles`    | `50`                              | No       | Maximum JSON trace files retained in `~/.dsh/gemini-enterprise-web/traces/` (clamped `1`–`500`).                 |

See [INSTALLATION.md](./INSTALLATION.md) for OS Chromium install commands, cURL backup steps, cookie refresh details, limits, and troubleshooting.

## Development

See [CONTRIBUTING.md](./CONTRIBUTING.md) for module layout, tests, formatting, and DSH hot-reload.

## License

[MIT](./LICENSE)
