# Installation & Configuration

Complete setup, credential import, configuration options, cookie refresh behavior, limits, and troubleshooting for `dsh-web-gemini-enterprise`.

## Install on Ubuntu (`dsh-web`)

Requirements: DSH with a `web` profile and Node `>= 20.3` (bundled with DSH).

> **Upgrading:** `dsh plugin add` of a tarball with the **same version number** keeps the old cached copy. Bump `version` in `package.json` before `npm pack`, or run `dsh plugin --profile web remove dsh-web-gemini-enterprise` first. To check what is installed, inspect `~/.dsh/profiles/web/node_modules/dsh-web-gemini-enterprise/package.json`.

```sh
# 1. Copy the package to the server (built with `npm pack` in the repo root)
scp dsh-web-gemini-enterprise-1.0.0.tgz you@server:~/

# 2. Install it into the web profile (pulls @deepseek-ai/schemastery from npm)
dsh plugin --profile web add ~/dsh-web-gemini-enterprise-1.0.0.tgz

# 3. Restart dsh web (if needed), then open:
#    More → Settings → Gemini Enterprise
#    Fill in API key, Cookie, Portal URL → Save (see "Settings" below)

# 4. Open the model picker and choose a model under "Gemini Enterprise" (e.g. gemini-4-neon)
```

To make it the default model, add this to `~/.dsh/profiles/web/cordis.patch.yml`:

```yaml
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: gemini-enterprise
    model: gemini-4-neon
```

If `dsh-web` runs as a systemd service, `~` is the home directory of that service's user.

## Settings

In `dsh-web`, click **More** (bottom-left) → **Settings** → **Gemini Enterprise**:

| Field                    | What to paste                                                                                        | Where it is stored                                 |
| ------------------------ | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| **API key**              | `key=AIza…` value from any `discoveryengine.clients6.google.com` request in DevTools → Network       | DSH credential store (`GEMINI_ENTERPRISE_API_KEY`) |
| **Cookie**               | That request's `Cookie` header value (multi-line or leading `Cookie:` is fine)                       | DSH credential store (`GEMINI_ENTERPRISE_COOKIE`)  |
| **Portal URL**           | The full portal URL, e.g. `https://<your-portal-host>/u/0/home/cid/<configId>`                       | `cordis.patch.yml` (`portalUrl`)                   |
| **Native Google Search** | Toggle switch (default: **on**) — enables `toolsSpec.webGroundingSpec` without enterprise datastores | `cordis.patch.yml` (`webSearch`)                   |

**Credential storage:** API key and cookie are written through DSH's credentials service (`0600` file inside a `0700` directory). The settings page never reads secrets back — it only shows **Configured.** or **Not configured.** Leave a secret field blank to keep its current value. `cordis.patch.yml` stores only credential _names_, never values.

If nothing is stored in DSH's credential store, environment variables `GEMINI_ENTERPRISE_API_KEY` and `GEMINI_ENTERPRISE_COOKIE` are used as fallback (including headless runs where the credential store is disabled).

### Recommended: Sign in with Browser (`ego-browser` or local Chrome CDP)

No browser extensions or manual copying needed:

1. Open **More → Settings → Gemini Enterprise**.
2. **With DSH `ego-browser`:** leave the optional CDP field blank, click **Open Portal in Browser**, sign in to Gemini Enterprise in DSH's Browser panel (`…/u/N/home/cid/…`), then click **Sync from Browser**.
3. **With local Chrome CDP:** start Chrome with `--remote-debugging-port=9222`, sign in to Gemini Enterprise, enter `9222` (or `http://127.0.0.1:9222`) in the CDP field, and click **Sync from Browser**.

The host reads your portal URL, API key, and all HttpOnly Google session cookies directly over CDP via DSH's Typert RPC (`geminiEnterprise/browserSync`) and writes secrets straight into DSH's `0600` credential store without sending them back to the browser UI. You can also trigger this from chat with `/gecookie`.

### Backup: DevTools `Copy as cURL` / `Copy as fetch` or individual fields

If you prefer not to use CDP:

- **DevTools paste:** In the Gemini Enterprise portal, open DevTools → Network, send a chat message, right-click any `discoveryengine.clients6.google.com` request → **Copy → Copy as cURL (bash)** or **Copy as fetch**, and paste into **Backup: Import from DevTools** (auto-saves when valid).
- **Individual fields:** Paste **API key**, **Cookie**, and **Portal URL** directly into their individual fields in the Settings form below and click **Save**.

> Treat copied cURL/fetch commands and Cookie headers like passwords.

## Configuration (`cordis.patch.yml`)

Override optional settings in the profile's `cordis.patch.yml`:

```yaml
- id: gemini-enterprise
  name: 'dsh-web-gemini-enterprise'
  config:
    # API key, cookie, portalUrl, and webSearch: use Settings → Gemini Enterprise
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
    providerId: gemini-enterprise
```

## Automatic cookie refresh

Two-tier strategy with **0 MB browser RAM at rest**:

1. **Tier 1 — Fast HTTP `RotateCookies` (every 25 min, ~200 ms):** Calls `accounts.google.com/RotateCookies` on `autoRotateMs` and on `401 AUTH` retries, persisting rotated cookies (`__Secure-1PSIDTS`, `__Secure-3PSIDTS`, `SIDCC`, `__Secure-1PSIDCC`, `__Secure-3PSIDCC`) back to DSH's credential store.
2. **Tier 2 — On-demand headless Chromium fallback (`lib/browser-refresh.js`):** When `browserRefresh: true` and HTTP rotation fails with `401 AUTH`, spawns headless Chromium via raw CDP over Node's built-in `WebSocket`, seeds current cookies into `~/.dsh/gemini-enterprise/chrome-profile`, visits `portalUrl`, extracts updated cookies (including `HttpOnly`) via `Network.getAllCookies`, saves them, and exits.
   - **Loop protection:** if Google redirects to interactive sign-in / 2FA (`AUTH_INTERACTIVE`), enforces a 15-minute cooldown instead of respawning Chromium.
   - **Ubuntu 24.04 AppArmor note:** if sharing a Playwright binary under `/opt/ms-playwright`, ensure `dsh` has read/execute access (`chmod -R a+rX /opt/ms-playwright`).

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

| DSH error                                      | Meaning / fix                                                                                                                                          |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `MISSING_CREDENTIAL …`                         | Fill in API key, cookie, and portal URL in **Settings → Gemini Enterprise**.                                                                           |
| `INVALID_CREDENTIAL portal URL has no /cid/…`  | Paste the full portal URL including `/home/cid/<configId>`.                                                                                            |
| `AUTH … API_KEY_INVALID` / `API_KEY_…_BLOCKED` | Wrong key (from another Google service). Import a DevTools **Copy as cURL** of a `discoveryengine.clients6.google.com` request (`AIza` + 35 chars).    |
| `AUTH` / `401` / `UNAUTHENTICATED`             | Cookie expired or missing HttpOnly cookies (`HSID`, `SSID`, `__Secure-1PSID`). Click **Sync from Browser** or paste a fresh DevTools **Copy as cURL**. |
| `AUTH` / `403`                                 | Account `/u/N/` does not have access to `/cid/…`; verify the portal URL.                                                                               |
| `INVALID_REQUEST … HTTP 400`                   | Check the message; if query length is exceeded, lower `contextWindow`.                                                                                 |
| `UPSTREAM answer state SKIPPED/FAILED`         | Google declined to answer (see skip reason in error text).                                                                                             |

Every auth error includes a safe credential summary (cookie names/count and last 4 characters of the key — never secret values), also logged under `journalctl -u dsh-web | grep gemini-enterprise`.
