# dsh-web-gemini-enterprise

Gemini Enterprise provider plugin for DeepSeek Harness (`dsh-web`).

## Repository structure

```text
├── lib/
│   ├── index.js            # Cordis entry, adapter, sessions, compaction, upload_to_gemini
│   ├── wire.js             # Discovery Engine REST/SSE client, cookies, error mapping
│   ├── protocol.js         # Prompt builders, JSON repair, tool-call parser
│   ├── client.js           # Settings UI, grounding view, /geweb, /gecompact
│   ├── remote.js           # Typert RPC bridge
│   ├── browser-refresh.js  # Raw-CDP Chromium launcher and headless cookie refresh
│   ├── live-browser.js     # Interactive screencast sign-in session
│   ├── loop-guard.js       # Tool-call repetition loop detection
│   └── trace.js            # Scrubbed anomaly trace writer
└── test/                   # Node built-in unit/integration tests
```

## Guidelines

- **UI primitives:** Reuse `DisclosureRow`, `WebBlock`, and icons from `@deepseek-ai/dsh-client-ui-primitives`. Match `dsh-client-ui-tool/src/client/tool/toolviews/web-row.tsx` in the DSH checkout.
- **Engineering standards:** Fix root causes cleanly with the smallest code footprint; avoid hacks, placeholder logic, and bloat. Add or update unit tests for behavioral changes.

## References

- `CONTRIBUTING.md`: development commands, live `dsh-web` testing, and release steps.
- `INSTALLATION.md`: prerequisites, Chromium discovery, installation, login methods, and configuration.
