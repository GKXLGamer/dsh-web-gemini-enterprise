# Contributing to `dsh-web-gemini-enterprise`

## Repository layout

| Path                     | Purpose                                                                                                                                                                                         |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lib/wire.js`            | Discovery Engine wire layer: `makeAuth`, `SAPISIDHASH`, portal config parsing, `widgetCreateSession`, `widgetStreamAssist`, `AssistAccumulator`, file upload and download, and `RotateCookies`. |
| `lib/protocol.js`        | Text tool-calling protocol: transcript rendering, schema pruning, tool deltas, and `<tool_call>` parser.                                                                                        |
| `lib/index.js`           | Cordis plugin entry, `Config` schema, `GeminiEnterpriseAdapter`, session persistence, and two-tier cookie refresh.                                                                              |
| `lib/client.js`          | Browser module in `window.__ModuleLoader__.load` format with the embedded browser Settings page, cURL backup dropdown, `/geweb` command, and `DisclosureRow` + `WebBlock` grounding renderer.   |
| `lib/live-browser.js`    | Embedded Chromium session over raw CDP for screencast frames, mouse and keyboard forwarding, and automatic credential capture.                                                                  |
| `lib/remote.js`          | Typert Remote service exposing `geminiEnterpriseWeb/browserStart`, `browserFrame`, `browserInput`, and `browserStop`.                                                                           |
| `lib/browser-refresh.js` | On-demand headless Chromium cookie refresh over raw CDP using Node's built-in `WebSocket`.                                                                                                      |
| `test/`                  | Unit tests using Node's built-in `node:test` runner.                                                                                                                                            |

## Development commands

```sh
npm install          # install runtime and dev dependencies (schemastery, husky, lint-staged, prettier)
npm run check        # syntax check (node --check lib/*.js) and test suite
npm test             # run node --test test/*.test.js
npm pack             # build dsh-web-gemini-enterprise-<version>.tgz
```

## Testing changes in a live `dsh-web` profile

DSH caches installed tarballs by package version. In-place edits or repacking the same version will not reload:

1. Bump `version` in `package.json`.
2. Run `npm run check && npm pack`.
3. Install the new tarball with `dsh plugin --profile web add ./dsh-web-gemini-enterprise-<version>.tgz`.

## UI guidelines for `lib/client.js`

- Keep `lib/client.js` bundler-free in the DSH `window.__ModuleLoader__.load` format.
- Reuse components from `@deepseek-ai/dsh-client-ui-primitives` (`DisclosureRow`, `WebBlock`, and icons) so Settings and grounding rows match built-in DSH web tool views.

## Pre-commit hooks

This repository uses Husky, `lint-staged`, and Prettier:

- Every commit formats staged files with Prettier via `npx lint-staged` and runs `npm run check`.
- Never commit live cookies, `AIza` keys, cURL dumps, or tenant portal URLs. Tests must use synthetic fixtures.

## Publishing a release

GitHub Actions builds and attaches the `.tgz` tarball and `SHA256SUMS.txt` to a GitHub Release when you push a matching `v*` tag or run the Release workflow manually:

```sh
npm version patch   # bumps package.json and creates the vX.Y.Z tag
git push origin main --follow-tags
```

## Issues and pull requests

1. Check existing GitHub issues before opening a new one.
2. Keep pull requests focused and add unit tests under `test/` for any wire, protocol, or browser change.
3. Run `npm run check` before pushing.
