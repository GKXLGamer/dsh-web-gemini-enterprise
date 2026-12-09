# dsh-web-gemini-enterprise

Gemini Enterprise as a native DSH LLM provider.

## Navigation

- **UI primitives (Settings & grounding rows):** reuse `@deepseek-ai/dsh-client-ui-primitives` (`DisclosureRow`, `WebBlock`, icons) and match `dsh-client-ui-tool/src/client/tool/toolviews/web-row.tsx` in the DSH checkout.
- **Hot-reload in DSH:** `dsh plugin add` caches by version — bump `version` in `package.json`, run `npm pack`, then install the new `.tgz` via `plugin_manager` (or `dsh plugin --profile web add`).

## Agent skills

### Issue tracker

Issues and specs live as GitHub issues; use the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The five canonical triage roles keep their default label strings. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
