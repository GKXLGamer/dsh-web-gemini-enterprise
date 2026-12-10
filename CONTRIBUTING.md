# Contributing to `dsh-web-gemini-enterprise`

## Repository layout

| Path                     | Purpose                                                                                                                                                                     |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lib/wire.js`            | Discovery Engine wire layer: `makeAuth`, `SAPISIDHASH`, portal config, `widgetCreateSession`, `widgetStreamAssist`, `AssistAccumulator`, file upload, and `RotateCookies`.  |
| `lib/protocol.js`        | Prompt tool-calling protocol: transcript rendering, schema pruning, and `<tool_call>` parser.                                                                               |
| `lib/index.js`           | Cordis plugin entry, `Config` schema, `GeminiEnterpriseAdapter`, session persistence, auto-compaction, and two-tier cookie refresh.                                         |
| `lib/client.js`          | Bundler-free `window.__ModuleLoader__.load` module: embedded browser Settings page, cURL backup, `/geweb` and `/gecompact` commands, and `DisclosureRow` + `WebBlock` rows. |
| `lib/live-browser.js`    | Embedded Chromium session over raw CDP for screencast frames, input forwarding, and credential capture.                                                                     |
| `lib/remote.js`          | Typert Remote service exposing `geminiEnterpriseWeb/browserStart`, `browserFrame`, `browserInput`, `browserStop`, and `sessionCompact`.                                     |
| `lib/browser-refresh.js` | On-demand headless Chromium cookie refresh over raw CDP using Node's built-in `WebSocket`.                                                                                  |
| `test/`                  | Unit tests using Node's built-in `node:test` runner.                                                                                                                        |

## Development commands

```sh
npm install            # install runtime and dev dependencies (schemastery, prettier)
npm run check          # syntax check (node --check lib/*.js) and test suite
npm test               # run node --test test/*.test.js
npm run format:check   # check formatting with Prettier
npx prettier --write . # format repository files
npm pack               # build dsh-web-gemini-enterprise-<version>.tgz
```

## Testing changes in a live `dsh-web` profile

DSH caches installed tarballs by version. Bump `version` in `package.json`, run `npm run check && npm pack`, and install with `dsh plugin --profile web add ./dsh-web-gemini-enterprise-<version>.tgz`.

## Guidelines

- Keep `lib/client.js` bundler-free in DSH's `window.__ModuleLoader__.load` format, reusing `@deepseek-ai/dsh-client-ui-primitives` (`DisclosureRow`, `WebBlock`, icons).
- Run `npm run check` and `npm run format:check` before pushing.
- Never commit live cookies, `AIza` keys, cURL dumps, or tenant portal URLs. Tests must use synthetic fixtures.

## Publishing a release

Pushing a `v*` tag matching `package.json` (or running the Release workflow manually) builds and attaches the `.tgz` tarball and `SHA256SUMS.txt` to a GitHub Release:

```sh
npm version patch
git push origin main --follow-tags
```
