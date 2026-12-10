# Installation and configuration

Dependencies, installation, login methods, `cordis.patch.yml` options, cookie refresh, limits, and troubleshooting for `dsh-web-gemini-enterprise`.

## Prerequisites

`dsh-web-gemini-enterprise` talks to a local Chromium or Chrome binary over raw Chrome DevTools Protocol using Node's built-in `WebSocket` (no `ego-browser`, Puppeteer, or browser extensions).

| Dependency                 | Requirement                   | Notes                                                                  |
| -------------------------- | ----------------------------- | ---------------------------------------------------------------------- |
| Node.js                    | 22+ (24 recommended)          | Bundled with DSH; built-in `WebSocket` handles raw CDP.                |
| DeepSeek Harness (`dsh`)   | `web` profile                 | Serves `dsh-web` and owns the `0600` credential store.                 |
| Chromium or Chrome         | Any recent binary             | Used for embedded login and Tier 2 refresh; optional with cURL backup. |
| `@deepseek-ai/schemastery` | Installed by `dsh plugin add` | Only runtime npm dependency.                                           |

### Step 1: install Chromium

```sh
# Ubuntu / Debian
sudo apt-get update && sudo apt-get install -y chromium-browser

# Debian / minimal Linux
sudo apt-get update && sudo apt-get install -y chromium

# Headless Ubuntu or ARM64 (Playwright Chromium, avoids snap confinement)
npx playwright install chromium
sudo npx playwright install-deps chromium

# macOS (Homebrew)
brew install --cask google-chrome
```

`lib/browser-refresh.js` searches for Chromium in order:

1. `chromiumPath` in `cordis.patch.yml`, then `CHROMIUM_PATH` or `CHROME_PATH`.
2. Playwright caches at `PLAYWRIGHT_BROWSERS_PATH`, `~/.cache/ms-playwright`, and `/opt/ms-playwright`.
3. System binaries (`~/.local/bin/chromium`, `/usr/local/bin/chromium`, `/usr/bin/chromium`, `/usr/bin/chromium-browser`, `/usr/bin/google-chrome`, `/usr/bin/google-chrome-stable`, and macOS `/Applications`).

If `dsh-web` runs as a dedicated service user and Chromium lives under `/opt/ms-playwright`, run `sudo chmod -R a+rX /opt/ms-playwright`.

### Step 2: install the plugin

```sh
git clone https://github.com/GKXLGamer/dsh-web-gemini-enterprise.git
cd dsh-web-gemini-enterprise && npm install && npm pack
dsh plugin --profile web add ./dsh-web-gemini-enterprise-<version>.tgz
```

`dsh plugin add` caches tarballs by version. Bump `version` in `package.json` before `npm pack`, or run `dsh plugin --profile web remove dsh-web-gemini-enterprise` first.

To set `gemini-enterprise-web` as the default model, add to `~/.dsh/profiles/web/cordis.patch.yml`:

```yaml
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: gemini-enterprise-web
    model: gemini-4-neon
```

## Login and settings

Run `/geweb` in any DSH chat, or open **More → Settings → Gemini Enterprise Web**.

### Embedded browser sign-in

1. Enter your Gemini Enterprise portal URL (`https://<your-portal-host>/u/0/home/cid/<config-id>`) and click **Open**.
2. Sign in with your Google account and open a chat.
3. The host captures your portal URL, `AIza` API key, and `HttpOnly` session cookies over CDP and writes secrets to the `0600` credential store (secrets never return to the browser UI). If the API key has not appeared yet, send one short chat message.
4. Closing Settings or 3 minutes of idle time stops Chromium and frees its RAM.

### Backup: Copy as cURL (bash) and manual settings

Expand the backup dropdown below the Native Google Search toggle:

- **Copy as cURL (bash).** In Chrome/Edge, open your portal, press F12 → **Network**, filter by `discoveryengine`, and send a message. Right-click any `discoveryengine.clients6.google.com` request → **Copy → Copy as cURL (bash)**, and paste into the import box. Saves automatically on paste.
- **Manual fields.** Edit API key, Cookie, and Portal URL directly and click **Save**.

| Field                  | Value                                                                                                                                                                     | Storage                                                |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| API key                | `?key=AIza...` from a `discoveryengine` request                                                                                                                           | DSH credential store (`GEMINI_ENTERPRISE_WEB_API_KEY`) |
| Cookie                 | Full `Cookie` header (with or without `Cookie:`)                                                                                                                          | DSH credential store (`GEMINI_ENTERPRISE_WEB_COOKIE`)  |
| Portal URL             | `https://<your-portal-host>/u/0/home/cid/<configId>`                                                                                                                      | `cordis.patch.yml` (`portalUrl`)                       |
| Native Google Search   | Toggle above backup dropdown (default on)                                                                                                                                 | `cordis.patch.yml` (`webSearch`)                       |
| Auto-compact threshold | Ratio of `contextWindow` (`0`–`1`, default `0.3` = 30%) or positive integer token cap (`>1`, e.g. `300000`); `0` disables. Run `/gecompact` in chat to compact on demand. | `cordis.patch.yml` (`compactThreshold`)                |

When no secret is stored, the plugin falls back to `GEMINI_ENTERPRISE_WEB_API_KEY` and `GEMINI_ENTERPRISE_WEB_COOKIE` environment variables. Treat cURL commands and `Cookie` headers like passwords.

## Configuration

Optional overrides in the profile's `cordis.patch.yml`:

```yaml
- id: gemini-enterprise-web
  name: 'dsh-web-gemini-enterprise'
  config:
    webSearch: true # native Google Search (webGroundingSpec) without enterprise datastores
    contextWindow: 1048576 # compaction threshold reported to DSH
    compactThreshold: 0.3 # ratio (0-1) of contextWindow or exact token cap (>1) to auto-summarize to a new session (0 disables)
    requestTimeoutMs: 300000
    autoRotateMs: 1500000 # 25 min HTTP RotateCookies interval (0 disables)
    browserRefresh: true # headless Chromium fallback on 401 AUTH
    chromiumPath: '' # optional explicit Chromium path
    timeZone: UTC # defaults to server time zone
    providerId: gemini-enterprise-web
```

## Automatic cookie refresh

1. **HTTP `RotateCookies`.** Runs every 25 minutes (~200 ms) and on `401 AUTH` retries, saving rotated cookies (`__Secure-1PSIDTS`, `__Secure-3PSIDTS`, `SIDCC`, `__Secure-1PSIDCC`, `__Secure-3PSIDCC`) to the credential store.
2. **On-demand headless Chromium.** When `browserRefresh: true` and HTTP rotation fails with `401 AUTH`, `lib/browser-refresh.js` spawns headless Chromium over raw CDP using `~/.dsh/gemini-enterprise-web/chrome-profile`, opens `portalUrl`, saves updated cookies, and exits. On interactive sign-in/2FA (`AUTH_INTERACTIVE`), it backs off for 15 minutes.

## Thinking, grounding, and models

- **Reasoning & grounding.** `content.thought`, planner narration, and `functionCall` steps stream live into the reasoning panel. `textGroundingMetadata` renders as expandable DSH `DisclosureRow` + `WebBlock` cards.
- **Model picker.** Populated from `modelConfigInfo.resolvedModels` in portal HTML (`auto` omits `modelId`). Tested tool-calling models: `gemini-4-neon`, `gemini-4-hydrogen`.

## Limits

| Capability          | Status / limit                                                                                            |
| ------------------- | --------------------------------------------------------------------------------------------------------- |
| Context window      | 1,048,576 tokens reported to DSH; `PROMPT_TOO_LARGE` triggers compaction.                                 |
| Max output          | 65,536 tokens. Widget API has no `maxTokens`, `temperature`, or `stop` fields.                            |
| Streaming           | Thinking and grounding stream live; answer text releases at completion to parse `<tool_call>` blocks.     |
| Images in           | Supported; DSH image blocks upload as `fileIds` into the Google session.                                  |
| Token / cache stats | Script-aware estimate (ASCII, code punctuation, CJK, +258/image); Google reports no counts or cache hits. |

## Troubleshooting

| DSH error                              | Cause and fix                                                                                                     |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `NO_CHROMIUM`                          | Install Chromium (Step 1) or set `chromiumPath` / `CHROMIUM_PATH`.                                                |
| `MISSING_CREDENTIAL`                   | Run `/geweb` to sign in, or paste a cURL command in the backup dropdown.                                          |
| `INVALID_CREDENTIAL` (no `/cid/...`)   | Enter the full portal URL including `/home/cid/<configId>`.                                                       |
| `AUTH` (`API_KEY_INVALID` / `BLOCKED`) | Key is from another service; sign in via `/geweb` or paste a fresh 39-char `AIza` key.                            |
| `AUTH` / `401` / `UNAUTHENTICATED`     | Cookie expired or missing `HttpOnly` cookies (`HSID`, `SSID`, `__Secure-1PSID`); re-sign in via `/geweb` or cURL. |
| `AUTH` (`403`)                         | Account `/u/N/` lacks access to `/cid/...`; check your portal URL.                                                |
| `INVALID_REQUEST` (HTTP 400)           | Inspect response text; if the query is too long, run `/gecompact` or lower `compactThreshold` / `contextWindow`.  |
| `UPSTREAM` (`SKIPPED` / `FAILED`)      | Google declined to answer; check the skip reason in the error message.                                            |

Auth errors log a redacted credential summary (cookie names, count, last 4 chars of key) to `journalctl -u dsh-web | grep gemini-enterprise`.
