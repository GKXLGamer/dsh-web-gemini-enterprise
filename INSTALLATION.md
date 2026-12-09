# Installation & Configuration

Complete dependency installation, setup, login methods, configuration options, cookie refresh behavior, limits, and troubleshooting for `dsh-web-gemini-enterprise`.

## Prerequisites & Dependencies

`dsh-web-gemini-enterprise` talks directly to a local Chromium/Chrome binary over raw Chrome DevTools Protocol (CDP) using Node's built-in `WebSocket`. **No `ego-browser`, Puppeteer, or browser extensions are required.**

| Dependency                     | Requirement                                 | Notes                                                                                                                             |
| ------------------------------ | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| **Node.js**                    | `>= 20.3` (Node 22+ / 24 recommended)       | Bundled with DSH; built-in `WebSocket` is used for raw CDP                                                                        |
| **DeepSeek Harness (`dsh`)**   | `web` profile                               | Serves `dsh-web` and manages the `0600` credential store                                                                          |
| **Chromium / Google Chrome**   | Any modern Chromium or Chrome binary        | Needed for embedded browser login and Tier-2 automatic cookie refresh (optional if you only use the `Copy as cURL (bash)` backup) |
| **`@deepseek-ai/schemastery`** | Installed automatically by `dsh plugin add` | Only runtime npm dependency                                                                                                       |

### Step 1: Install Chromium (copy-paste)

Pick the option matching your machine:

```sh
# Ubuntu / Debian (system Chromium)
sudo apt-get update && sudo apt-get install -y chromium-browser

# Debian / minimal Linux (where package is named `chromium`)
sudo apt-get update && sudo apt-get install -y chromium

# Headless Ubuntu / ARM64 (Playwright Chromium — avoids Ubuntu snap confinement issues)
npx playwright install chromium
sudo npx playwright install-deps chromium

# macOS (Homebrew)
brew install --cask google-chrome
```

**Auto-discovery order (`lib/browser-refresh.js`):**

1. `chromiumPath` in `cordis.patch.yml`, then `CHROMIUM_PATH` or `CHROME_PATH` environment variables
2. Playwright caches (`PLAYWRIGHT_BROWSERS_PATH`, `~/.cache/ms-playwright`, `/opt/ms-playwright`)
3. System binaries (`/usr/local/bin/chromium`, `/usr/bin/chromium`, `/usr/bin/chromium-browser`, `/usr/bin/google-chrome`, `/usr/bin/google-chrome-stable`, `/Applications/Google Chrome.app/...`)

> **Shared Playwright cache on Ubuntu 24.04:** if `dsh-web` runs as a dedicated service user (e.g. `dsh`) and Chromium lives in `/opt/ms-playwright`, ensure it is readable and executable: `sudo chmod -R a+rX /opt/ms-playwright`.

### Step 2: Build & Install the Plugin (copy-paste)

```sh
# 1. Clone and install dependencies
git clone https://github.com/GKXLGamer/dsh-web-gemini-enterprise.git
cd dsh-web-gemini-enterprise
npm install

# 2. Pack the tarball
npm pack

# 3. Install into the DSH web profile
dsh plugin --profile web add ./dsh-web-gemini-enterprise-*.tgz
```

> **Upgrading:** `dsh plugin add` caches tarballs by version number. Bump `version` in `package.json` before `npm pack`, or run `dsh plugin --profile web remove dsh-web-gemini-enterprise` first. Inspect installed version at `~/.dsh/profiles/web/node_modules/dsh-web-gemini-enterprise/package.json`.

To set `gemini-enterprise-web` as the default model, add this to `~/.dsh/profiles/web/cordis.patch.yml`:

```yaml
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: gemini-enterprise-web
    model: gemini-4-neon
```

If `dsh-web` runs as a systemd service, `~` is the home directory of that service's user.

## Login & Settings (`/geweb`)

Type `/geweb` in any DSH chat, or open **More → Settings → Gemini Enterprise Web**.

### Recommended: Embedded Browser Sign-In

The Settings page renders an interactive Chromium browser directly in the UI:

1. Enter your Gemini Enterprise **Portal URL** (`https://<your-portal-host>/u/0/home/cid/<config-id>`) in the address bar and click **Open**.
2. Sign in normally with your Google account and open a chat.
3. As soon as the portal loads, the host automatically extracts your **Portal URL**, **API key**, and all **HttpOnly Google session cookies** over CDP and saves secrets directly into DSH's `0600` credential store (secrets are never sent back to the browser UI). If the API key hasn't been captured yet, send one short message in the chat.
4. Closing Settings (or 3 minutes of idle time) shuts down Chromium automatically (0 MB RAM at rest).

### Backup: `Copy as cURL (bash)` & Manual Settings

Expand **Backup: Copy as cURL (bash) & manual settings** below the embedded browser:

- **Copy as cURL (bash):** In Chrome/Edge, open your Gemini Enterprise portal → **F12** → **Network** → send a message → right-click any `discoveryengine.clients6.google.com` request → **Copy → Copy as cURL (bash)** → paste into the box. It parses API key, full `Cookie` header (including `HttpOnly`), and Portal URL and auto-saves.
- **Manual fields:** Edit **API key**, **Cookie**, **Portal URL**, and **Native Google Search** individually and click **Save**.

| Field                    | What to paste                                                                                        | Where it is stored                                     |
| ------------------------ | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| **API key**              | `key=AIza…` value from any `discoveryengine.clients6.google.com` request                             | DSH credential store (`GEMINI_ENTERPRISE_WEB_API_KEY`) |
| **Cookie**               | Full `Cookie` header value (multi-line or leading `Cookie:` is fine)                                 | DSH credential store (`GEMINI_ENTERPRISE_WEB_COOKIE`)  |
| **Portal URL**           | Full portal URL, e.g. `https://<your-portal-host>/u/0/home/cid/<configId>`                           | `cordis.patch.yml` (`portalUrl`)                       |
| **Native Google Search** | Toggle switch (default: **on**) — enables `toolsSpec.webGroundingSpec` without enterprise datastores | `cordis.patch.yml` (`webSearch`)                       |

**Credential storage:** API key and cookie are written through DSH's credentials service (`0600` file inside a `0700` directory). The Settings UI never reads secrets back — it only shows **Configured.** or **Not configured.** If nothing is stored, environment variables `GEMINI_ENTERPRISE_WEB_API_KEY` and `GEMINI_ENTERPRISE_WEB_COOKIE` are used as fallback.

> Treat copied cURL commands and Cookie headers like passwords.

## Configuration (`cordis.patch.yml`)

Override optional settings in the profile's `cordis.patch.yml`:

```yaml
- id: gemini-enterprise-web
  name: 'dsh-web-gemini-enterprise'
  config:
    # API key, cookie, portalUrl, and webSearch: use Settings → Gemini Enterprise Web (/geweb)
    webSearch: true # native Google Search (webGroundingSpec) without enterprise datastores
    grounding: false # true = also search tenant datastores + web
    generation: false # true = allow Gemini image/video generation
    mediaDir: ~/.gemini-enterprise/media
    contextWindow: 1048576 # compaction threshold reported to DSH
    requestTimeoutMs: 300000
    autoRotateMs: 1500000 # 25 min HTTP RotateCookies interval (0 disables timer)
    browserRefresh: true # headless Chromium fallback on 401 AUTH
    chromiumPath: '' # optional explicit Chromium path; auto-detects Playwright & system binaries
    timeZone: UTC # default: server time zone
    providerId: gemini-enterprise-web
```

## Automatic cookie refresh

Two-tier strategy with **0 MB browser RAM at rest**:

1. **Tier 1 — Fast HTTP `RotateCookies` (every 25 min, ~200 ms):** Calls `accounts.google.com/RotateCookies` on `autoRotateMs` and on `401 AUTH` retries, persisting rotated cookies (`__Secure-1PSIDTS`, `__Secure-3PSIDTS`, `SIDCC`, `__Secure-1PSIDCC`, `__Secure-3PSIDCC`) back to DSH's credential store.
2. **Tier 2 — On-demand headless Chromium fallback (`lib/browser-refresh.js`):** When `browserRefresh: true` and HTTP rotation fails with `401 AUTH`, spawns headless Chromium via raw CDP over Node's built-in `WebSocket`, seeds current cookies into `~/.dsh/gemini-enterprise-web/chrome-profile`, visits `portalUrl`, extracts updated cookies (including `HttpOnly`) via `Network.getAllCookies`, saves them, and exits.
   - **Loop protection:** if Google redirects to interactive sign-in / 2FA (`AUTH_INTERACTIVE`), enforces a 15-minute cooldown instead of respawning Chromium.

## Thinking & grounding display

| Stream part                                             | Shown in DSH                                                                       |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `content.thought: true`                                 | Model thoughts in the reasoning block                                              |
| Planner narration before an agent step                  | Thinking                                                                           |
| `` markers                                              | Bold **Title** heading in thinking                                                 |
| `functionCall` (deduplicated)                           | `→ Transfer to agent: …`, `Web search · …`, or `Web fetch · …`                     |
| `textGroundingMetadata` (`references[]` + `segments[]`) | Expandable native DSH `DisclosureRow` + `WebBlock` card with claim-mapped snippets |
| Text after the last agent step                          | Final answer                                                                       |

## Image & video generation

Set `generation: true` to send `imageGenerationSpec` and `videoGenerationSpec`. Generated media is downloaded from `…:downloadFile`, base64-decoded, saved to `<mediaDir>/<fileId>.<ext>`, and reported as `[Generated image saved to /path/…png]`.

## Model selection

DSH's model picker mirrors the portal's `modelConfigInfo.resolvedModels` embedded in the portal HTML (`auto` omits `modelId`). Recommended models for tool calling: `gemini-4-neon`, `gemini-4-hydrogen`.

## Limits

| Capability          | Status / Limit                                                                                             |
| ------------------- | ---------------------------------------------------------------------------------------------------------- |
| Context window      | 1,048,576 tokens reported to DSH (~500k single query accepted; `PROMPT_TOO_LARGE` triggers DSH compaction) |
| Max output          | 65,536 tokens (widget API does not expose `maxTokens`, `temperature`, or `stop`)                           |
| Streaming           | Thinking/grounding streams live; answer text releases at completion for `<tool_call>` parsing              |
| Images in           | Supported (uploaded as `fileIds` into the Google session)                                                  |
| Token / cache stats | Estimated at 4 chars/token; Google does not report real counts or cache hits                               |

## Troubleshooting

| DSH error                                      | Meaning / fix                                                                                                                                                  |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NO_CHROMIUM` / `Chromium binary not found`    | Install Chromium (see Step 1 above) or set `chromiumPath` / `CHROMIUM_PATH`.                                                                                   |
| `MISSING_CREDENTIAL …`                         | Run `/geweb` and sign in via the embedded browser (or expand the cURL backup).                                                                                 |
| `INVALID_CREDENTIAL portal URL has no /cid/…`  | Enter the full portal URL including `/home/cid/<configId>`.                                                                                                    |
| `AUTH … API_KEY_INVALID` / `API_KEY_…_BLOCKED` | Wrong key (from another Google service). Sign in via `/geweb` or paste a fresh DevTools **Copy as cURL (bash)** (`AIza` + 35 chars).                           |
| `AUTH` / `401` / `UNAUTHENTICATED`             | Cookie expired or missing `HttpOnly` cookies (`HSID`, `SSID`, `__Secure-1PSID`). Sign in again via `/geweb` or paste a fresh DevTools **Copy as cURL (bash)**. |
| `AUTH` / `403`                                 | Account `/u/N/` does not have access to `/cid/…`; verify the portal URL.                                                                                       |
| `INVALID_REQUEST … HTTP 400`                   | Check the message; if query length is exceeded, lower `contextWindow`.                                                                                         |
| `UPSTREAM answer state SKIPPED/FAILED`         | Google declined to answer (see skip reason in error text).                                                                                                     |

Every auth error includes a safe credential summary (cookie names/count and last 4 characters of the key — never secret values), also logged under `journalctl -u dsh-web | grep gemini-enterprise`.
