# Contributing to `dsh-web-gemini-enterprise`

## Repository layout

| Path                     | Purpose                                                                                                                                                                                |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lib/wire.js`            | Discovery Engine wire layer: `makeAuth`, `SAPISIDHASH`, portal config parsing, `widgetCreateSession`, `widgetStreamAssist`, `AssistAccumulator`, file upload/download, `RotateCookies` |
| `lib/protocol.js`        | Prompt-based tool-calling protocol: transcript rendering, schema pruning, tool deltas, `<tool_call>` parser                                                                            |
| `lib/index.js`           | Cordis plugin entry, `Config` schema, `GeminiEnterpriseAdapter`, session persistence, two-tier cookie refresh orchestration                                                            |
| `lib/client.js`          | Browser module (`window.__ModuleLoader__.load`): Settings page, one-paste import, native `DisclosureRow` + `WebBlock` grounding renderer (hand-written, no bundler)                    |
| `lib/live-browser.js`    | Interactive embedded Chromium session over raw CDP (screencast frames, mouse/keyboard input, auto-auth capture)                                                                        |
| `lib/remote.js`          | Typert Remote service (`geminiEnterpriseWeb/browserStart`, `browserFrame`, `browserInput`, `browserStop`)                                                                              |
| `lib/browser-refresh.js` | On-demand headless Chromium cookie refresh over raw CDP (`WebSocket`)                                                                                                                  |
| `test/`                  | Unit tests using Node's built-in `node:test` runner                                                                                                                                    |

## Development commands

```sh
npm install          # install runtime + dev dependencies (schemastery, husky, lint-staged, prettier)
npm run check        # syntax check (node --check lib/*.js) + test suite
npm test             # run node --test test/*.test.js
npm pack             # build dsh-web-gemini-enterprise-<version>.tgz
```

## Testing changes in a live `dsh-web` profile

DSH caches installed tarballs by package version. In-place edits or repacking the same version will not reload:

1. Bump `version` in `package.json`.
2. Run `npm run check && npm pack`.
3. Install the new `.tgz` into the `web` profile (`dsh plugin --profile web add ./dsh-web-gemini-enterprise-<version>.tgz`).

## UI guidelines (`lib/client.js`)

- Keep `lib/client.js` bundler-free in DSH's `window.__ModuleLoader__.load` format.
- Reuse native primitives from `@deepseek-ai/dsh-client-ui-primitives` (`DisclosureRow`, `WebBlock`, icons) so Settings and grounding rows match DSH's built-in web tool views.

## Pre-commit guardrails

This repository uses **Husky** + **lint-staged** + **Prettier**:

- Every commit formats staged files via Prettier (`npx lint-staged`) and runs `npm run check` (`node --check lib/*.js && npm test`).
- Never commit live cookies, `AIza…` keys, cURL dumps, or tenant portal URLs. Tests must use synthetic/sanitized fixtures only.

## Issues & pull requests

1. Check existing GitHub issues before opening a new one.
2. Keep PRs focused and include unit tests under `test/` for any wire or protocol behavior change.
3. Ensure `npm run check` passes before pushing.
