# dsh-web-gemini-enterprise

Gemini Enterprise provider plugin for DeepSeek Harness (`dsh-web`).

## Navigation

- **UI components.** Reuse `DisclosureRow`, `WebBlock`, and icons from `@deepseek-ai/dsh-client-ui-primitives`. Match `dsh-client-ui-tool/src/client/tool/toolviews/web-row.tsx` in the DSH checkout.
- **Hot-reload in DSH.** `dsh plugin add` caches by version. Bump `version` in `package.json`, run `npm pack`, and install the new `.tgz` with `plugin_manager` or `dsh plugin --profile web add`.
