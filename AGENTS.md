# dsh-web-gemini-enterprise

Gemini Enterprise provider plugin for DeepSeek Harness (`dsh-web`).

## Navigation

- **UI components.** Reuse `DisclosureRow`, `WebBlock`, and icons from `@deepseek-ai/dsh-client-ui-primitives`. Match `dsh-client-ui-tool/src/client/tool/toolviews/web-row.tsx` in the DSH checkout.
- **Hot-reload in DSH.** `dsh plugin add` caches by version. Bump `version` in `package.json`, run `npm pack`, and install the new `.tgz` with `plugin_manager` or `dsh plugin --profile web add`.

## Agent skills

### Issue tracker

Issues and specs live as GitHub issues. Use the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The five canonical triage roles keep their default label strings. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout with `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
