# Installation and configuration

This guide covers dependencies, installation, login methods, `cordis.patch.yml` options, cookie refresh, limits, and troubleshooting for `dsh-web-gemini-enterprise`.

## Prerequisites and dependencies

`dsh-web-gemini-enterprise` talks to a local Chromium or Chrome binary over raw Chrome DevTools Protocol using Node's built-in `WebSocket`. It does not need `ego-browser`, Puppeteer, or browser extensions.

| Dependency                 | Requirement                          | Notes                                                                                                |
| -------------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| Node.js                    | 20.3 or newer, 22+ or 24 recommended | Bundled with DSH. Built-in `WebSocket` handles raw CDP.                                              |
| DeepSeek Harness (`dsh`)   | `web` profile                        | Serves `dsh-web` and owns the `0600` credential store.                                               |
| Chromium or Google Chrome  | Any recent binary                    | Used for embedded browser login and Tier 2 cookie refresh. Optional if you only use the cURL backup. |
| `@deepseek-ai/schemastery` | Installed by `dsh plugin add`        | Only runtime npm dependency.                                                                         |

### Step 1: install Chromium

Run the command that matches your machine:

```sh
# Ubuntu or Debian (system Chromium)
sudo apt-get update && sudo apt-get install -y chromium-browser

# Debian or minimal Linux (package named chromium)
sudo apt-get update && sudo apt-get install -y chromium

# Headless Ubuntu or ARM64 (Playwright Chromium, avoids Ubuntu snap confinement)
npx playwright install chromium
sudo npx playwright install-deps chromium

# macOS (Homebrew)
brew install --cask google-chrome
```

`lib/browser-refresh.js` searches for Chromium in this order:

1. `chromiumPath` in `cordis.patch.yml`, then the `CHROMIUM_PATH` or `CHROME_PATH` environment variables.
2. Playwright caches at `PLAYWRIGHT_BROWSERS_PATH`, `~/.cache/ms-playwright`, and `/opt/ms-playwright`.
3. System binaries at `/usr/local/bin/chromium`, `/usr/bin/chromium`, `/usr/bin/chromium-browser`, `/usr/bin/google-chrome`, `/usr/bin/google-chrome-stable`, and macOS `/Applications` paths.

If `dsh-web` runs as a dedicated service user on Ubuntu 24.04 and Chromium lives under `/opt/ms-playwright`, make the directory readable and executable with `sudo chmod -R a+rX /opt/ms-playwright`.

### Step 2: build and install the plugin

```sh
git clone https://github.com/GKXLGamer/dsh-web-gemini-enterprise.git
cd dsh-web-gemini-enterprise
npm install
npm pack
dsh plugin --profile web add ./dsh-web-gemini-enterprise-*.tgz
```

`dsh plugin add` caches tarballs by version number. Bump `version` in `package.json` before running `npm pack`, or run `dsh plugin --profile web remove dsh-web-gemini-enterprise` first. Check the installed version in `~/.dsh/profiles/web/node_modules/dsh-web-gemini-enterprise/package.json`.

To make `gemini-enterprise-web` the default model, add this block to `~/.dsh/profiles/web/cordis.patch.yml`:

```yaml
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: gemini-enterprise-web
    model: gemini-4-neon
```

When `dsh-web` runs under systemd, `~` is the home directory of that service user.

## Login and settings

Run `/geweb` in any DSH chat, or open More, then Settings, then Gemini Enterprise Web.

### Embedded browser sign-in

The Settings page displays an interactive Chromium viewport:

1. Enter your Gemini Enterprise portal URL, for example `https://<your-portal-host>/u/0/home/cid/<config-id>`, in the address bar and click Open.
2. Sign in with your Google account and open a chat.
3. Once the portal loads, the host reads your portal URL, API key, and all `HttpOnly` Google session cookies over CDP and writes secrets to the DSH `0600` credential store. Secrets never return to the browser UI. If the API key has not been captured yet, send one short message in the chat.
4. Closing Settings, or leaving the browser idle for 3 minutes, stops Chromium and frees its RAM.

### Backup: Copy as cURL (bash) and manual settings

Expand the backup dropdown below the Native Google Search toggle:

- **Copy as cURL (bash).** In Chrome or Edge, open your Gemini Enterprise portal, press F12, open the Network tab, and send a message. Right-click any `discoveryengine.clients6.google.com` request, open Copy, choose Copy as cURL (bash), and paste it into the import box. The plugin parses the API key, full `Cookie` header, and portal URL, then saves them.
- **Manual fields.** Edit the API key, cookie, and portal URL fields and click Save.

| Field                | What to paste                                                                                                       | Where DSH stores it                                    |
| -------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| API key              | The `key=AIza...` value from a `discoveryengine.clients6.google.com` request                                        | DSH credential store (`GEMINI_ENTERPRISE_WEB_API_KEY`) |
| Cookie               | The full `Cookie` header value, with or without a `Cookie:` prefix                                                  | DSH credential store (`GEMINI_ENTERPRISE_WEB_COOKIE`)  |
| Portal URL           | Full portal URL, for example `https://<your-portal-host>/u/0/home/cid/<configId>`                                   | `cordis.patch.yml` (`portalUrl`)                       |
| Native Google Search | Toggle above the backup dropdown, on by default, enables `toolsSpec.webGroundingSpec` without enterprise datastores | `cordis.patch.yml` (`webSearch`)                       |

The DSH credentials service writes the API key and cookie to a `0600` file inside a `0700` directory. The Settings UI shows only Configured or Not configured and never reads secrets back. When no secret is stored, the plugin falls back to the `GEMINI_ENTERPRISE_WEB_API_KEY` and `GEMINI_ENTERPRISE_WEB_COOKIE` environment variables.

Treat copied cURL commands and `Cookie` headers like passwords.

## Configuration

Override optional settings in the profile's `cordis.patch.yml`:

```yaml
- id: gemini-enterprise-web
  name: 'dsh-web-gemini-enterprise'
  config:
    # Set API key, cookie, portalUrl, and webSearch in Settings under Gemini Enterprise Web (/geweb)
    webSearch: true # enable native Google Search (webGroundingSpec) without enterprise datastores
    grounding: false # also search tenant datastores and web
    generation: false # allow Gemini image and video generation
    mediaDir: ~/.gemini-enterprise/media
    contextWindow: 1048576 # compaction threshold reported to DSH
    requestTimeoutMs: 300000
    autoRotateMs: 1500000 # 25 min HTTP RotateCookies interval, 0 disables timer
    browserRefresh: true # headless Chromium fallback on 401 AUTH
    chromiumPath: '' # optional explicit Chromium path
    timeZone: UTC # defaults to server time zone
    providerId: gemini-enterprise-web
```

## Automatic cookie refresh

The plugin refreshes cookies in two tiers and keeps 0 MB of browser RAM at rest:

1. **HTTP `RotateCookies`.** Runs every 25 minutes and takes about 200 ms. It calls `accounts.google.com/RotateCookies` on the `autoRotateMs` timer and on `401 AUTH` retries, then saves rotated cookies (`__Secure-1PSIDTS`, `__Secure-3PSIDTS`, `SIDCC`, `__Secure-1PSIDCC`, `__Secure-3PSIDCC`) to the DSH credential store.
2. **On-demand headless Chromium.** When `browserRefresh` is true and HTTP rotation fails with `401 AUTH`, `lib/browser-refresh.js` spawns headless Chromium over raw CDP, seeds current cookies into `~/.dsh/gemini-enterprise-web/chrome-profile`, opens `portalUrl`, saves updated cookies via `Network.getAllCookies`, and exits. If Google redirects to interactive sign-in or 2FA (`AUTH_INTERACTIVE`), the plugin waits 15 minutes before trying Chromium again.

## Thinking and grounding display

| Stream part                                               | Shown in DSH                                                                  |
| --------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `content.thought: true`                                   | Model thoughts in the reasoning block                                         |
| Planner narration before an agent step                    | Thinking                                                                      |
| `` markers                                                | Bold title heading in thinking                                                |
| `functionCall` (deduplicated)                             | Agent transfer, web search, or web fetch row                                  |
| `textGroundingMetadata` (`references[]` and `segments[]`) | Expandable DSH `DisclosureRow` and `WebBlock` card with claim-mapped snippets |
| Text after the last agent step                            | Final answer                                                                  |

## Image and video generation

Set `generation: true` to send `imageGenerationSpec` and `videoGenerationSpec`. The plugin downloads generated media from `:downloadFile`, decodes base64, saves the file to `<mediaDir>/<fileId>.<ext>`, and appends `[Generated image saved to /path/...png]` to the answer.

## Model selection

The DSH model picker reads `modelConfigInfo.resolvedModels` from the portal HTML. Selecting `auto` omits `modelId`. Tested tool-calling models are `gemini-4-neon` and `gemini-4-hydrogen`.

## Limits

| Capability            | Status or limit                                                                                                        |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Context window        | 1,048,576 tokens reported to DSH. Queries up to about 500k tokens succeed; `PROMPT_TOO_LARGE` triggers DSH compaction. |
| Max output            | 65,536 tokens. The widget API has no `maxTokens`, `temperature`, or `stop` fields.                                     |
| Streaming             | Thinking and grounding stream live. Answer text releases at completion so the parser can extract `<tool_call>` blocks. |
| Images in             | Supported. DSH image blocks upload as `fileIds` into the Google session.                                               |
| Token and cache stats | Estimated at 4 characters per token. Google reports no real counts or cache hits.                                      |

## Troubleshooting

| DSH error                                              | Meaning and fix                                                                                                                                                          |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `NO_CHROMIUM` or `Chromium binary not found`           | Install Chromium using Step 1, or set `chromiumPath` or `CHROMIUM_PATH`.                                                                                                 |
| `MISSING_CREDENTIAL`                                   | Run `/geweb` and sign in with the embedded browser, or expand the cURL backup.                                                                                           |
| `INVALID_CREDENTIAL portal URL has no /cid/...`        | Enter the full portal URL including `/home/cid/<configId>`.                                                                                                              |
| `AUTH` with `API_KEY_INVALID` or `API_KEY_..._BLOCKED` | The key belongs to another Google service. Sign in through `/geweb` or paste a fresh DevTools Copy as cURL (bash) request with an `AIza` 39-character key.               |
| `AUTH`, `401`, or `UNAUTHENTICATED`                    | The cookie expired or lacks `HttpOnly` cookies (`HSID`, `SSID`, `__Secure-1PSID`). Sign in again through `/geweb` or paste a fresh DevTools Copy as cURL (bash) request. |
| `AUTH` with `403`                                      | Account `/u/N/` lacks access to `/cid/...`. Check your portal URL.                                                                                                       |
| `INVALID_REQUEST` with HTTP 400                        | Read the response text. If the query is too long, lower `contextWindow`.                                                                                                 |
| `UPSTREAM answer state SKIPPED/FAILED`                 | Google declined to answer. Check the skip reason in the error message.                                                                                                   |

Every auth error includes a redacted credential summary with cookie names, cookie count, and the last 4 characters of the key. The same line writes to `journalctl -u dsh-web | grep gemini-enterprise`.
