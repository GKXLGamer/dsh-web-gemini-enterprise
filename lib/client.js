// Browser half: Settings → Gemini Enterprise Web, /geweb command, and native grounding rows.
// Hand-written in DSH's window.__ModuleLoader__.load format (no bundler). Secrets write through
// DSH's credentials domain and are never read back; portalUrl and webSearch are ordinary settings.
window.__ModuleLoader__.load({
  id: 'dsh-web-gemini-enterprise',
  factory: (require) => {
    const module = { exports: {} }
    const { jsx, jsxs } = require('react/jsx-runtime')
    const React = require('react')
    const P = require('@deepseek-ai/dsh-client-ui-primitives')
    const { createSnapshotStore } = require('@deepseek-ai/dsh-client-store')

    // ---- backup DevTools cURL / fetch import ------------------------------------------------------------
    const PORTAL_RE = /https:\/\/[^/\s'"]+?\/u\/\d+\/home\/cid\/[\w-]+/
    const HTTP_ONLY = ['HSID', 'SSID', '__Secure-1PSID']
    const QUOTES = [
      ["\\$'", "((?:[^'\\\\]|\\\\.)*)", (v) => v.replace(/\\'/g, "'").replace(/\\\\/g, '\\')],
      ["'", "([^']*)", (v) => v],
      ['"', '((?:[^"\\\\]|\\\\.)*)', (v) => v.replace(/\\"/g, '"').replace(/\\\\/g, '\\')],
    ]

    function flagValue(s, flagRe, prefix = '') {
      for (const [open, body, unesc] of QUOTES) {
        const m = s.match(new RegExp(`(?:^|\\s)(?:${flagRe})\\s+${open}${prefix}${body}${open.slice(-1)}`, 'i'))
        if (m) return unesc(m[1])
      }
    }

    /** Parses a DevTools "Copy as cURL (bash)" of any discoveryengine request or a raw Cookie header. */
    function parseImport(input) {
      const s = String(input || '').trim()
      const cookie =
        flagValue(s, '-b|--cookie') ||
        flagValue(s, '-H|--header', 'cookie:\\s*') ||
        s.match(/"cookie"\s*:\s*"((?:[^"\\]|\\.)*)"/i)?.[1] ||
        (/(?:^|[;\s])(?:SAPISID|__Secure-3PAPISID)=/.test(s) && !/^(?:curl|fetch)\b/i.test(s)
          ? s.replace(/^cookie:\s*/i, '')
          : undefined)
      const cid = s.match(/configId\\*"\s*:\s*\\*"([\w-]+)/)?.[1]
      const user = s.match(/x-goog-authuser["']?\s*:\s*["']?(\d+)/i)?.[1] ?? '0'
      const origin =
        flagValue(s, '-H|--header', '(?:origin|referer):\\s*')?.match(/^https:\/\/[^/'"\s]+/i)?.[0] ||
        s.match(/"(?:origin|referer)"\s*:\s*"(https:\/\/[^/"\s]+)/i)?.[1]
      const values = {
        apiKey: s.match(/[?&]key=([\w-]+)/)?.[1],
        cookie,
        portalUrl: s.match(PORTAL_RE)?.[0] || (origin && cid ? `${origin}/u/${user}/home/cid/${cid}` : undefined),
      }
      const filled = Object.keys(values).filter((f) => typeof values[f] === 'string' && values[f].trim())
      const lacking = values.cookie ? HTTP_ONLY.filter((n) => !new RegExp(`(?:^|;\\s*)${n}=`).test(values.cookie)) : []
      const badKey = Boolean(values.apiKey) && !/^AIza[\w-]{35}$/.test(values.apiKey.trim())
      return { values, filled, lacking, badKey }
    }

    const SETTINGS_NS = 'gemini-enterprise-web'
    const LOCALE_NS = 'settings.geminiEnterpriseWeb'
    const SECRETS = {
      apiKey: { refField: 'apiKeyEnv', fallback: 'GEMINI_ENTERPRISE_WEB_API_KEY' },
      cookie: { refField: 'cookieEnv', fallback: 'GEMINI_ENTERPRISE_WEB_COOKIE' },
    }

    const en = {
      title: 'Gemini Enterprise Web',
      description: 'Use your Gemini Enterprise seat as a model provider.',
      apiKey: 'API key',
      apiKeyHint: 'The ?key=AIza... value from a discoveryengine request. Leave blank to keep the current key.',
      cookie: 'Cookie',
      cookieHint: 'Cookie header from a discoveryengine request in DevTools. Replace when requests fail with AUTH.',
      portalUrl: 'Portal URL',
      portalUrlHint: 'Full portal URL, e.g. https://<your-portal-host>/u/0/home/cid/<config-id>.',
      webSearch: 'Native Google Search',
      webSearchHint: 'Send toolsSpec.webGroundingSpec on every request for built-in Google Search.',
      compactThreshold: 'Auto-compact threshold',
      compactThresholdHint:
        'Ratio of contextWindow (0–1, e.g. 0.3 = 30%) or exact token count (>1, e.g. 300000) before summarizing to a new session. 0 disables.',
      set: 'Configured.',
      unset: 'Not configured.',
      overridden: 'Overridden',
      reset: 'Reset to default',
      invalid: 'Invalid value.',
      readOnly: 'Settings are read-only in this deployment.',
      unavailable: 'Gemini Enterprise Web plugin is not loaded.',
      save: 'Save',
      saving: 'Saving...',
      saveFailed: 'Save rejected by deployment; edits kept.',
      importTitle: 'Copy as cURL (bash)',
      importHint: 'In DevTools Network, send a message, Copy as cURL (bash) on any discoveryengine request, and paste.',
      importPlaceholder: "curl 'https://discoveryengine.clients6.google.com/...' -b '...'",
      importButton: 'Fill and Save',
      importFilled: 'Filled:',
      importSaved: 'Saved:',
      importSave: 'Click Save to store them.',
      importNothing: 'Nothing recognised. Paste a Copy as cURL (bash) command or raw Cookie header.',
      importLacking: 'Cookie lacks required HttpOnly session cookies:',
      importLackingFix: 'Use DevTools Copy as cURL (bash) so HttpOnly cookies are included.',
      importNoKey: 'No API key found; send one chat message first, then copy again.',
      importBadKey: 'API key does not match the 39-character AIza format.',
      backupSummary: 'Backup: Copy as cURL (bash) and manual settings',
      backupHint: 'Or edit API key, Cookie, and Portal URL below.',
      cmdLabel: 'Gemini Enterprise Web',
      cmdDesc: 'Open Gemini Enterprise Web browser login and settings',
      compactCmdLabel: 'Compact Gemini Enterprise Session',
      compactCmdDesc: 'Summarize the current Google session and move the next turn to a fresh session',
      compactRunning: 'Compacting Gemini Enterprise session...',
      compactDone: 'Compacted session. Next turn starts in a fresh Google session.',
      compactFailed: 'Compaction failed:',
      browserUrlPlaceholder: 'Enter your Gemini Enterprise portal URL (https://<host>/...)',
      browserGo: 'Open',
      browserClose: 'Close',
      browserStarting: 'Starting browser...',
      browserEmpty: 'Enter your portal URL above and click Open to sign in and save credentials.',
      browserStatusConnected: 'Signed in',
      browserStatusUnset: 'Not signed in',
      browserCaptured: 'Signed in. Credentials saved.',
      browserNoKeyNote: 'Send one chat message to capture the API key.',
      browserError: 'Browser error:',
      browserRpcUnavailable: 'Embedded browser RPC unavailable; reload or use the cURL backup below.',
    }
    const zh = {
      description: '将 Gemini Enterprise 席位用作模型提供方。',
      apiKey: 'API Key',
      apiKeyHint: '开发者工具中 discoveryengine 请求的 ?key=AIza... 值，留空则保留当前密钥。',
      cookieHint: '开发者工具网络面板中 discoveryengine 请求的 Cookie 请求头，出现 AUTH 错误时更新。',
      portalUrl: '门户地址',
      portalUrlHint: '完整门户地址，例如 https://<your-portal-host>/u/0/home/cid/<config-id>。',
      webSearch: '原生 Google 搜索',
      webSearchHint: '每次请求发送 toolsSpec.webGroundingSpec 以启用内置 Google 搜索。',
      compactThreshold: '自动压缩阈值',
      compactThresholdHint:
        '上下文窗口比例（0–1，如 0.3 表示 30%）或固定 Token 数（>1，如 300000），达到后自动总结并切换到新会话；填 0 关闭。',
      set: '已配置。',
      unset: '未配置。',
      overridden: '已覆盖',
      reset: '恢复默认',
      invalid: '值无效。',
      readOnly: '本部署的设置为只读。',
      unavailable: 'Gemini Enterprise Web 插件未加载。',
      save: '保存',
      saving: '保存中...',
      saveFailed: '保存被拒绝，已保留你的修改。',
      importTitle: '复制为 cURL (bash)',
      importHint: '在开发者工具网络面板发送一条消息，右键任意 discoveryengine 请求选择“复制为 cURL (bash)”并粘贴。',
      importButton: '填入并保存',
      importFilled: '已填入：',
      importSaved: '已保存：',
      importSave: '点击保存以存储。',
      importNothing: '无法识别，请粘贴“复制为 cURL (bash)”命令或原始 Cookie 请求头。',
      importLacking: 'Cookie 缺少必需的 HttpOnly 会话 Cookie：',
      importLackingFix: '请使用开发者工具“复制为 cURL (bash)”以包含 HttpOnly Cookie。',
      importNoKey: '未找到 API Key，请先发送一条消息再重新复制。',
      importBadKey: 'API Key 不符合 39 位 AIza 格式。',
      backupSummary: '备用：复制为 cURL (bash) 与手动设置',
      backupHint: '也可以在下方分别编辑 API Key、Cookie 和门户地址。',
      cmdDesc: '打开 Gemini Enterprise Web 浏览器登录与设置页',
      compactCmdLabel: '压缩 Gemini Enterprise 会话',
      compactCmdDesc: '总结当前 Google 会话，并在下一轮切换到全新会话',
      compactRunning: '正在压缩 Gemini Enterprise 会话...',
      compactDone: '会话已压缩，下一轮将切换到新 Google 会话。',
      compactFailed: '压缩失败：',
      browserUrlPlaceholder: '输入你的 Gemini Enterprise 门户地址 (https://<host>/...)',
      browserGo: '打开',
      browserClose: '关闭',
      browserStarting: '正在启动浏览器...',
      browserEmpty: '在上方输入门户地址并点击打开，登录后自动保存凭据。',
      browserStatusConnected: '已登录',
      browserStatusUnset: '未登录',
      browserCaptured: '已登录，凭据已保存。',
      browserNoKeyNote: '请在对话中发送一条消息以捕获 API Key。',
      browserError: '浏览器错误：',
      browserRpcUnavailable: '内嵌浏览器 RPC 不可用，请刷新页面或展开下方 cURL 备用选项。',
    }

    // ---- Unified stylesheet (Settings / Browser / ImportBox / Grounding rows) ----------------------------
    const STYLE_ID = 'dsh-web-gemini-enterprise/styles'
    const CSS = [
      '.ge-sec{max-width:960px;color:var(--dsw-alias-label-primary);display:flex;flex-direction:column;gap:12px}',
      '.ge-head{display:flex;align-items:center;justify-content:space-between;gap:12px}',
      '.ge-title{margin:0;font-size:18px;font-weight:600}',
      '.ge-desc{margin:2px 0 0;font-size:13px;color:var(--dsw-alias-label-tertiary)}',
      '.ge-badge{font-size:12px;font-weight:500;padding:3px 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-tertiary)}',
      '.ge-badge.on{color:var(--dsw-alias-status-success,#3fb950)}',
      '.ge-card{display:flex;flex-direction:column;gap:4px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px}',
      '.ge-toggle{display:inline-flex;align-items:center;gap:8px;font-size:13px;font-weight:600;cursor:pointer}',
      '.ge-toggle.off{cursor:default}',
      '.ge-hint{font-size:12px;color:var(--dsw-alias-label-tertiary)}',
      '.ge-details{border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:8px 12px}',
      '.ge-summary{cursor:pointer;font-size:13px;font-weight:600;user-select:none}',
      '.ge-backup{display:flex;flex-direction:column;gap:14px;padding-top:12px}',
      '.ge-import{display:flex;flex-direction:column;gap:8px}',
      '.ge-import-title{font-size:14px;font-weight:600}',
      '.ge-ta{width:100%;font-family:monospace;font-size:12px;resize:vertical;background:transparent;color:inherit}',
      '.ge-btn{padding:5px 12px;font-size:13px;border-radius:6px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer;text-decoration:none}',
      '.ge-btn-sm{padding:4px 8px}',
      '.ge-br{display:flex;flex-direction:column;gap:8px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;overflow:hidden;background:var(--dsw-alias-bg-layer-1)}',
      '.ge-bar{display:flex;align-items:center;gap:6px;padding:8px 10px;border-bottom:1px solid var(--dsw-alias-border-l2)}',
      '.ge-url{flex:1;min-width:0;font-family:monospace;font-size:12px;padding:5px 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary)}',
      '.ge-banner{padding:6px 12px;font-size:12px;border-bottom:1px solid var(--dsw-alias-border-l2)}',
      '.ge-banner.ok{color:var(--dsw-alias-status-success,#3fb950)}',
      '.ge-banner.err{color:var(--dsw-alias-status-danger,#f85149)}',
      '.ge-vp{position:relative;width:100%;background:#0d1117;outline:none;cursor:auto;display:flex;align-items:center;justify-content:center;overflow:hidden}',
      '.ge-vp.on{cursor:default}',
      '.ge-vp-img{width:100%;height:100%;object-fit:contain;display:block;user-select:none}',
      '.ge-vp-empty{padding:24px;text-align:center;font-size:13px;color:var(--dsw-alias-label-tertiary);max-width:460px}',
      '.ge-trace{display:flex;flex-direction:column;gap:4px}',
      '.ge-web-sep{flex:none;width:2px;height:2px;border-radius:1px;margin:0 8px;background:var(--dsw-alias-label-caption)}',
      '.ge-web-summary{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(24px + var(--dsh-content-font-delta,0px))}',
      '.ge-web-link{color:inherit;text-decoration:underline;text-decoration-style:dotted;text-decoration-color:var(--dsw-alias-label-caption);text-underline-offset:2px}',
      '.ge-web-link:hover{color:var(--dsw-alias-label-primary);text-decoration-style:solid}',
      '.ge-web-body-wrap{padding-top:4px}',
    ].join('')

    /** Bridges the plugin's settings scope and the credentials domain onto the page. */
    class GeminiEnterpriseCardController {
      constructor(scope, ctx) {
        this.scope = scope
        this.ctx = ctx
        this.disposed = false
        this.credSeq = 0
        this.creds = { apiKey: { configured: false, writable: true }, cookie: { configured: false, writable: true } }
        this.form = new P.SettingsFormModel(
          scope,
          [
            P.settingsTextField('portalUrl'),
            {
              field: 'webSearch',
              format: (v) => (v === false ? 'false' : 'true'),
              parse: (text) => ({ kind: 'set', value: text !== 'false' }),
            },
            {
              field: 'compactThreshold',
              format: (v) => (typeof v === 'number' && Number.isFinite(v) ? String(v) : '0.3'),
              parse: (text) => {
                const trimmed = text.trim()
                if (!trimmed) return { kind: 'clear' }
                const n = Number(trimmed)
                return Number.isFinite(n) && n >= 0 && (n <= 1 || Number.isInteger(n))
                  ? { kind: 'set', value: n }
                  : undefined
              },
            },
          ],
          Object.keys(SECRETS).map((field) => ({ field, write: (text) => this.writeSecret(field, text) }))
        )
        this.store = createSnapshotStore(this.projection())
        this.unsubscribe = [
          this.form.bind(() => this.form.shell()).subscribe(() => this.store.set(this.projection())),
          scope.subscribe(() => {
            this.readCredentials()
          }),
        ]
        this.readCredentials()
      }

      ref(field) {
        const declared = this.scope.getSnapshot().value?.[SECRETS[field].refField]
        return typeof declared === 'string' && declared.length > 0 ? declared : SECRETS[field].fallback
      }

      projection() {
        return {
          ...this.form.shell(),
          portalUrl: this.form.field('portalUrl'),
          webSearch: this.form.field('webSearch'),
          compactThreshold: this.form.field('compactThreshold'),
          apiKey: this.form.field('apiKey'),
          cookie: this.form.field('cookie'),
          apiKeyState: this.creds.apiKey,
          cookieState: this.creds.cookie,
        }
      }

      async readCredentials() {
        if (this.disposed) return
        const seq = ++this.credSeq
        const fields = Object.keys(SECRETS)
        let response
        try {
          response = await this.ctx.remote.credentials.describe(fields.map((f) => this.ref(f)))
        } catch {
          return
        }
        if (this.disposed || seq !== this.credSeq || !response?.ok) return
        for (const f of fields) {
          const view = response.value[this.ref(f)]
          this.creds[f] = { configured: view?.configured ?? false, writable: view?.writable ?? true }
        }
        this.store.set(this.projection())
      }

      async writeSecret(field, value) {
        const res = await this.ctx.remote.credentials.set(this.ref(field), value)
        if (res && res.ok === false) return false
        await this.readCredentials()
        return this.creds[field].configured
      }

      async browserRpc(endpoint, args = {}) {
        const connection = this.ctx.get('connection')
        if (!connection?.rpc || typeof connection.rpc.call !== 'function') {
          return { ok: false, code: 'RPC_UNAVAILABLE' }
        }
        let result
        try {
          result = await connection.rpc.call('/api', `geminiEnterpriseWeb/${endpoint}`, { args })
        } catch (err) {
          return { ok: false, message: err?.message || 'RPC call failed' }
        }
        if (!result || result.ok !== true) {
          if (result?.error?.code === 'gateway/invocation-unavailable') {
            return { ok: false, code: 'RPC_UNAVAILABLE' }
          }
          return { ok: false, message: result?.error?.message || 'RPC call failed' }
        }
        return result.value
      }

      inject() {
        return {
          hooks: { geminiEnterpriseWebCard: this.store },
          edit: (field, text) => this.form.actions().edit(field, text),
          resetField: (field) => this.form.actions().resetField(field),
          save: async () => {
            if (this.form.shell().invalid) return false
            await this.form.save()
            return !this.form.shell().failed
          },
          discard: () => this.form.actions().discard(),
          refreshCredentials: () => this.readCredentials(),
          browserRpc: (endpoint, args) => this.browserRpc(endpoint, args),
        }
      }

      dispose() {
        this.disposed = true
        for (const off of this.unsubscribe) off()
        this.form.dispose()
      }
    }

    function secretField(props, s, field, id) {
      const { t } = props
      const state = s[`${field}State`]
      return jsx(P.SettingsSecretField, {
        id,
        label: t(field),
        hint: t(`${field}Hint`),
        disabled: !state.writable || s.saving,
        text: s[field].text,
        configured: state.configured,
        stateLabel: state.configured ? t('set') : t('unset'),
        onEdit: (text) => props.edit(field, text),
      })
    }

    function GeminiEnterpriseCard(props) {
      const { t } = props
      const s = props.useGeminiEnterpriseWebCard((snapshot) => snapshot)
      return jsxs(P.SettingsForm, {
        labels: {
          unavailable: t('unavailable'),
          readOnly: t('readOnly'),
          saveFailed: t('saveFailed'),
          save: t('save'),
          saving: t('saving'),
        },
        state: s,
        onSave: props.save,
        onDiscard: props.discard,
        children: [
          secretField(props, s, 'apiKey', 'plugin-config-gemini-enterprise-web-api-key'),
          secretField(props, s, 'cookie', 'plugin-config-gemini-enterprise-web-cookie'),
          jsx(P.SettingsValueField, {
            id: 'plugin-config-gemini-enterprise-web-portal-url',
            label: t('portalUrl'),
            hint: t('portalUrlHint'),
            overriddenLabel: t('overridden'),
            resetLabel: t('reset'),
            invalidLabel: t('invalid'),
            disabled: !s.writable || s.saving,
            ...s.portalUrl,
            onEdit: (text) => props.edit('portalUrl', text),
            onReset: () => props.resetField('portalUrl'),
          }),
          jsx(P.SettingsValueField, {
            id: 'plugin-config-gemini-enterprise-web-compact-threshold',
            label: t('compactThreshold'),
            hint: t('compactThresholdHint'),
            overriddenLabel: t('overridden'),
            resetLabel: t('reset'),
            invalidLabel: t('invalid'),
            disabled: !s.writable || s.saving,
            ...s.compactThreshold,
            onEdit: (text) => props.edit('compactThreshold', text),
            onReset: () => props.resetField('compactThreshold'),
          }),
        ],
      })
    }

    /** Paste box that fills and auto-saves the form. */
    function ImportBox(props) {
      const { t } = props
      const s = props.useGeminiEnterpriseWebCard((snapshot) => snapshot)
      const busy = !s.writable || s.saving
      const [text, setText] = React.useState('')
      const [msg, setMsg] = React.useState('')
      const applyImport = async (raw, e) => {
        if (busy) return
        e?.preventDefault()
        const input = String(raw ?? '').slice(0, 262_144)
        const r = parseImport(input)
        if (!r.filled.length) {
          setText('')
          return setMsg(t('importNothing'))
        }
        for (const f of r.filled) props.edit(f, r.values[f].trim())
        const names = r.filled.map((f) => t(f)).join(', ')
        const warnings = [
          r.filled.includes('apiKey') ? '' : t('importNoKey'),
          r.badKey ? t('importBadKey') : '',
          r.lacking.length ? `${t('importLacking')} ${r.lacking.join(', ')}. ${t('importLackingFix')}` : '',
        ].filter(Boolean)
        if (r.badKey || r.lacking.length) {
          setText('')
          return setMsg([`${t('importFilled')} ${names}. ${t('importSave')}`, ...warnings].join(' '))
        }
        setMsg(t('saving'))
        try {
          if ((await props.save()) === false) return setMsg(t('saveFailed'))
          setMsg([`${t('importSaved')} ${names}.`, ...warnings].join(' '))
        } catch {
          setMsg(t('saveFailed'))
        } finally {
          setText('')
        }
      }
      return jsxs('div', {
        className: 'ge-import',
        children: [
          jsx('div', { className: 'ge-import-title', children: t('importTitle') }),
          jsx('div', { className: 'ge-hint', children: t('importHint') }),
          jsx('textarea', {
            id: 'plugin-config-gemini-enterprise-web-import',
            className: 'ge-ta',
            rows: 2,
            value: text,
            placeholder: t('importPlaceholder'),
            disabled: busy,
            spellCheck: false,
            autoComplete: 'off',
            onPaste: (e) => {
              const pasted = e.clipboardData?.getData('text') || ''
              if (!busy && pasted.trim()) applyImport(pasted, e)
            },
            onChange: (e) => setText(e.target.value),
          }),
          jsx('div', {
            children: jsx('button', {
              type: 'button',
              className: 'ge-btn',
              disabled: busy || !text.trim(),
              onClick: () => applyImport(text),
              children: t('importButton'),
            }),
          }),
          jsx('div', { className: 'ge-hint', children: msg || t('backupHint') }),
        ],
      })
    }

    const eventModifiers = (e) => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0)

    /** Interactive embedded browser rendered inside Settings → Gemini Enterprise Web. */
    function EmbeddedBrowser(props) {
      const { t } = props
      const s = props.useGeminiEnterpriseWebCard((snapshot) => snapshot)
      const [urlInput, setUrlInput] = React.useState(s.portalUrl.text || '')
      const [br, setBr] = React.useState({
        running: false,
        starting: false,
        frame: '',
        vpSize: { width: 1080, height: 680 },
        authInfo: null,
        errMsg: '',
      })
      const seqRef = React.useRef(0)
      const genRef = React.useRef(0)
      const lastMoveRef = React.useRef(0)
      const savedPortalRef = React.useRef(s.portalUrl.text || '')
      const lastAuthKeyRef = React.useRef('')
      const vpRef = React.useRef(null)
      const autoStartedRef = React.useRef(false)
      const urlFocusedRef = React.useRef(false)
      const browserRpcRef = React.useRef(props.browserRpc)
      browserRpcRef.current = props.browserRpc
      const applyStateRef = React.useRef(null)
      const sendInputRef = React.useRef(null)
      const coordsOfRef = React.useRef(null)

      React.useEffect(() => {
        if (s.portalUrl.text && !urlInput) setUrlInput(s.portalUrl.text)
        if (s.portalUrl.text) savedPortalRef.current = s.portalUrl.text
      }, [s.portalUrl.text])

      const applyState = React.useCallback(
        (st) => {
          if (!st) return
          if (st.ok === false) {
            const errMsg = st.code === 'RPC_UNAVAILABLE' ? t('browserRpcUnavailable') : st.message || t('browserError')
            setBr((b) => ({ ...b, running: false, errMsg }))
            return
          }
          const authKey = st.auth?.captured
            ? `${st.auth.portalUrl}|${Boolean(st.auth.hasApiKey)}|${st.auth.cookieCount}`
            : ''
          const authChanged = Boolean(authKey && authKey !== lastAuthKeyRef.current)
          setBr((b) => {
            const running = Boolean(st.running)
            const validDims = Number.isFinite(st.width) && st.width > 0 && Number.isFinite(st.height) && st.height > 0
            const vpSize =
              validDims && (st.width !== b.vpSize.width || st.height !== b.vpSize.height)
                ? { width: st.width, height: st.height }
                : b.vpSize
            const validFrame =
              typeof st.frame === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(st.frame) ? st.frame : ''
            const frame = running ? validFrame || b.frame : ''
            const authInfo = authChanged ? st.auth : b.authInfo
            if (
              b.errMsg === '' &&
              b.running === running &&
              b.vpSize === vpSize &&
              b.frame === frame &&
              b.authInfo === authInfo
            ) {
              return b
            }
            return { ...b, errMsg: '', running, vpSize, frame, authInfo }
          })
          if (!st.running) seqRef.current = 0
          else if (typeof st.frameSeq === 'number') seqRef.current = st.frameSeq
          if (st.url && st.url !== 'about:blank' && !urlFocusedRef.current) setUrlInput(st.url)
          if (authChanged) {
            lastAuthKeyRef.current = authKey
            props.refreshCredentials?.()
            if (st.auth.portalUrl && st.auth.portalUrl !== savedPortalRef.current) {
              savedPortalRef.current = st.auth.portalUrl
              props.edit('portalUrl', st.auth.portalUrl)
              Promise.resolve(props.save()).catch(() => {})
            }
          }
        },
        [props, t]
      )
      applyStateRef.current = applyState

      const launch = React.useCallback(
        async (targetUrl) => {
          const u = String(targetUrl ?? urlInput ?? '').trim()
          if (!u) return
          setBr((b) => ({ ...b, starting: true, errMsg: '' }))
          try {
            applyState(await props.browserRpc?.('browserStart', { startRequest: { url: u } }))
            setTimeout(() => vpRef.current?.focus?.(), 50)
          } catch (err) {
            setBr((b) => ({ ...b, errMsg: `${t('browserError')} ${err?.message || err}` }))
          } finally {
            setBr((b) => ({ ...b, starting: false }))
          }
        },
        [urlInput, props, applyState, t]
      )

      React.useEffect(() => {
        if (!autoStartedRef.current && s.portalUrl.text) {
          autoStartedRef.current = true
          launch(s.portalUrl.text)
        }
      }, [s.portalUrl.text, launch])

      React.useEffect(() => {
        if (!br.running) return
        let active = true
        let inFlight = false
        const gen = genRef.current
        const id = setInterval(async () => {
          if (!active || inFlight) return
          inFlight = true
          try {
            const st = await browserRpcRef.current?.('browserFrame', { frameRequest: { sinceSeq: seqRef.current } })
            if (active && gen === genRef.current) applyStateRef.current?.(st)
          } catch {
          } finally {
            inFlight = false
          }
        }, 180)
        return () => {
          active = false
          clearInterval(id)
        }
      }, [br.running])

      React.useEffect(
        () => () => {
          genRef.current++
          browserRpcRef.current?.('browserStop', {})?.catch(() => {})
        },
        []
      )

      const coordsOf = (e) => {
        const rect = vpRef.current?.getBoundingClientRect()
        if (!rect || !rect.width || !rect.height) return { x: 0, y: 0 }
        return {
          x: Math.round(((e.clientX - rect.left) / rect.width) * br.vpSize.width),
          y: Math.round(((e.clientY - rect.top) / rect.height) * br.vpSize.height),
        }
      }
      coordsOfRef.current = coordsOf

      const sendInput = (payload) => {
        if (!br.running) return
        const gen = genRef.current
        props.browserRpc?.('browserInput', { inputRequest: { ...payload, sinceSeq: seqRef.current } })?.then(
          (st) => {
            if (gen === genRef.current) applyState(st)
          },
          () => {}
        )
      }
      sendInputRef.current = sendInput

      React.useEffect(() => {
        const el = vpRef.current
        if (!el || !br.running) return
        const onWheel = (e) => {
          e.preventDefault()
          sendInputRef.current?.({
            type: 'wheel',
            ...coordsOfRef.current(e),
            deltaX: e.deltaX,
            deltaY: e.deltaY,
            modifiers: eventModifiers(e),
          })
        }
        el.addEventListener('wheel', onWheel, { passive: false })
        return () => el.removeEventListener('wheel', onWheel)
      }, [br.running])

      const handleMouse = (type) => (e) => {
        if (!br.running) return
        if (type === 'mouseDown') vpRef.current?.focus?.()
        e.preventDefault()
        const { x, y } = coordsOf(e)
        sendInput({ type, x, y, button: e.button, clickCount: e.detail || 1, modifiers: eventModifiers(e) })
      }

      const handleKey = (type) => (e) => {
        if (!br.running) return
        if (e.isComposing || e.key === 'Process' || e.keyCode === 229) return
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'v') return // allow native onPaste
        e.preventDefault()
        e.stopPropagation()
        const isChar = e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey
        sendInput({
          type,
          key: e.key,
          code: e.code,
          keyCode: e.keyCode || 0,
          modifiers: eventModifiers(e),
          ...(type === 'keyDown' ? { text: isChar ? e.key : e.key === 'Enter' ? '\r' : '' } : {}),
        })
      }

      return jsxs('div', {
        className: 'ge-br',
        children: [
          jsxs('form', {
            className: 'ge-bar',
            onSubmit: (e) => {
              e.preventDefault()
              if (br.starting) return
              if (br.running) sendInput({ type: 'navigate', url: urlInput })
              else launch(urlInput)
            },
            children: [
              jsx('button', {
                type: 'button',
                className: 'ge-btn ge-btn-sm',
                disabled: !br.running,
                title: 'Back',
                onClick: () => sendInput({ type: 'back' }),
                children: '←',
              }),
              jsx('button', {
                type: 'button',
                className: 'ge-btn ge-btn-sm',
                disabled: !br.running,
                title: 'Reload',
                onClick: () => sendInput({ type: 'reload' }),
                children: '↻',
              }),
              jsx('input', {
                type: 'text',
                className: 'ge-url',
                value: urlInput,
                placeholder: t('browserUrlPlaceholder'),
                spellCheck: false,
                autoComplete: 'off',
                onFocus: () => (urlFocusedRef.current = true),
                onBlur: () => (urlFocusedRef.current = false),
                onChange: (e) => setUrlInput(e.target.value),
              }),
              jsx('button', {
                type: 'submit',
                className: 'ge-btn',
                disabled: br.starting || !urlInput.trim(),
                children: br.starting ? t('browserStarting') : t('browserGo'),
              }),
              br.running &&
                jsx('button', {
                  type: 'button',
                  className: 'ge-btn',
                  onClick: () => {
                    genRef.current++
                    seqRef.current = 0
                    setBr((b) => ({ ...b, running: false, frame: '' }))
                    props.browserRpc?.('browserStop', {})?.catch(() => {})
                  },
                  children: t('browserClose'),
                }),
            ],
          }),
          br.authInfo?.captured &&
            jsx('div', {
              className: 'ge-banner ok',
              children: `${t('browserCaptured')} (${br.authInfo.cookieCount} cookies${br.authInfo.hasApiKey ? ', API key' : ''}).${br.authInfo.hasApiKey ? '' : ` ${t('browserNoKeyNote')}`}`,
            }),
          br.errMsg && jsx('div', { className: 'ge-banner err', children: br.errMsg }),
          jsx('div', {
            ref: vpRef,
            tabIndex: 0,
            className: br.running ? 'ge-vp on' : 'ge-vp',
            style: { aspectRatio: `${br.vpSize.width} / ${br.vpSize.height}` },
            onMouseDown: handleMouse('mouseDown'),
            onMouseUp: handleMouse('mouseUp'),
            onMouseMove: (e) => {
              if (!br.running) return
              const now = Date.now()
              if (now - lastMoveRef.current < 50) return
              lastMoveRef.current = now
              sendInput({ type: 'mouseMove', ...coordsOf(e), modifiers: eventModifiers(e) })
            },
            onContextMenu: (e) => {
              if (br.running) e.preventDefault()
            },
            onKeyDown: handleKey('keyDown'),
            onKeyUp: handleKey('keyUp'),
            onCompositionEnd: (e) => {
              if (br.running && e.data) sendInput({ type: 'insertText', text: e.data })
            },
            onPaste: (e) => {
              if (!br.running) return
              const text = e.clipboardData?.getData('text')
              if (text) {
                e.preventDefault()
                sendInput({ type: 'insertText', text })
              }
            },
            children: br.frame
              ? jsx('img', { src: br.frame, alt: 'Embedded browser', draggable: false, className: 'ge-vp-img' })
              : jsx('div', {
                  className: 'ge-vp-empty',
                  children: br.starting ? t('browserStarting') : t('browserEmpty'),
                }),
          }),
        ],
      })
    }

    /** Settings → Gemini Enterprise Web: embedded browser first, cURL & manual settings below. */
    function GeminiEnterpriseSection(props) {
      const { t } = props
      const s = props.useGeminiEnterpriseWebCard((snapshot) => snapshot)
      const connected = Boolean(s.apiKeyState?.configured && s.cookieState?.configured && s.portalUrl?.text)
      const toggleDisabled = !s.writable || s.saving
      return jsxs('div', {
        className: 'ge-sec',
        children: [
          jsxs('div', {
            className: 'ge-head',
            children: [
              jsxs('div', {
                children: [
                  jsx('h2', { className: 'ge-title', children: t('title') }),
                  jsx('p', { className: 'ge-desc', children: t('description') }),
                ],
              }),
              jsx('span', {
                className: connected ? 'ge-badge on' : 'ge-badge',
                children: connected ? t('browserStatusConnected') : t('browserStatusUnset'),
              }),
            ],
          }),
          jsx(EmbeddedBrowser, props),
          jsxs('div', {
            className: 'ge-card',
            children: [
              jsxs('label', {
                htmlFor: 'plugin-config-gemini-enterprise-web-web-search',
                className: toggleDisabled ? 'ge-toggle off' : 'ge-toggle',
                children: [
                  jsx('input', {
                    id: 'plugin-config-gemini-enterprise-web-web-search',
                    type: 'checkbox',
                    checked: s.webSearch.text !== 'false',
                    disabled: toggleDisabled,
                    onChange: (e) => {
                      props.edit('webSearch', e.target.checked ? 'true' : 'false')
                      Promise.resolve(props.save()).catch(() => {})
                    },
                  }),
                  t('webSearch'),
                ],
              }),
              jsx('div', { className: 'ge-hint', children: t('webSearchHint') }),
            ],
          }),
          jsxs('details', {
            className: 'ge-details',
            children: [
              jsx('summary', { className: 'ge-summary', children: t('backupSummary') }),
              jsxs('div', {
                className: 'ge-backup',
                children: [jsx(ImportBox, props), jsx(GeminiEnterpriseCard, props)],
              }),
            ],
          }),
        ],
      })
    }

    // ---- Native DisclosureRow + WebBlock grounding rows -------------------------------------------------
    const WEB_BLOCK_LABELS = {
      noResults: 'No results',
      sourcesTruncated: 'Sources truncated',
      http: 'HTTP',
      contentTruncated: 'Content truncated',
      markdown: {
        code: {
          copyLabel: 'Copy',
          copiedLabel: 'Copied',
          toolbarLabels: { codeLabel: 'Code', wrapLabel: 'Wrap', unwrapLabel: 'Unwrap' },
        },
        footnotes: 'Footnotes',
      },
    }

    function parseLinks(raw, bullets = false) {
      const re = bullets
        ? /^-\s*\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)(?:\s*[—–-]\s*(.+))?$/gm
        : /\[([^\[\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g
      return [...raw.matchAll(re)].map((m) => ({
        title: m[1].trim(),
        url: m[2].trim(),
        ...(m[3] ? { snippet: m[3].trim() } : {}),
      }))
    }

    const WEB_PREFIXES = [
      [
        'Web search · ',
        'search',
        'Web search',
        (rest, lines) => ({ summary: rest, sources: parseLinks(lines.slice(1).join('\n'), true) }),
      ],
      [
        'Web fetch · ',
        'fetch',
        'Web fetch',
        (rest) => {
          const sources = parseLinks(rest)
          return { summary: sources[0]?.url || rest, sources }
        },
      ],
      [
        'Web sources · ',
        'search',
        'Web search',
        (rest) => {
          const sources = parseLinks(rest)
          return { summary: `${sources.length} sources`, sources }
        },
      ],
    ]

    function classifyGroundingParagraph(block) {
      const lines = block
        .trim()
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
      const head = lines[0] || ''
      for (const [prefix, kind, title, parse] of WEB_PREFIXES) {
        if (head.startsWith(prefix)) return { kind, title, ...parse(head.slice(prefix.length).trim(), lines) }
      }
      return null
    }

    function NativeWebTraceRow({ seg }) {
      const [open, setOpen] = React.useState(false)
      const Icon = seg.kind === 'fetch' ? P.IconBrowseOutlineRegular : P.IconGlobeOutlineRegular
      const hasCard = seg.kind === 'search' && seg.sources.length > 0 && typeof P.WebBlock === 'function'
      const firstUrl = seg.kind === 'fetch' ? seg.sources[0]?.url : undefined
      return jsx(P.DisclosureRow, {
        icon: Icon && jsx(Icon, { size: 14 }),
        title: seg.title,
        running: false,
        open,
        expandable: hasCard,
        expandOnRowClick: hasCard,
        keepContentWhenOpen: true,
        onToggle: hasCard ? () => setOpen((v) => !v) : undefined,
        collapsedContent: jsxs(React.Fragment, {
          children: [
            jsx('span', { className: 'ge-web-sep', 'aria-hidden': 'true' }),
            firstUrl
              ? jsx('a', {
                  className: 'ge-web-summary ge-web-link',
                  href: firstUrl,
                  target: '_blank',
                  rel: 'noopener noreferrer',
                  onClick: (e) => e.stopPropagation(),
                  children: firstUrl,
                })
              : jsx('span', { className: 'ge-web-summary', title: seg.summary, children: seg.summary }),
          ],
        }),
        children:
          open && hasCard
            ? jsx('div', {
                className: 'ge-web-body-wrap',
                children: jsx(P.WebBlock, {
                  kind: 'search',
                  sources: seg.sources,
                  truncated: false,
                  labels: WEB_BLOCK_LABELS,
                }),
              })
            : undefined,
      })
    }

    function SearchBrowseReasoningBody({ text, running, renderFactorySlot }) {
      const segments = React.useMemo(() => {
        if (typeof text !== 'string' || !WEB_PREFIXES.some(([p]) => text.includes(p))) return null
        const out = []
        let plain = []
        const flush = () => {
          if (!plain.length) return
          out.push({ type: 'plain', text: plain.join('\n\n') })
          plain = []
        }
        for (const p of text.split(/\n{2,}/)) {
          const hit = classifyGroundingParagraph(p)
          if (hit) {
            flush()
            out.push({ type: 'web', ...hit })
          } else plain.push(p)
        }
        flush()
        return out
      }, [text])
      if (!segments) return renderFactorySlot('conversation.chat.reasoning.content', { text, running })
      return jsx('div', {
        className: 'ge-trace',
        children: segments.map((seg, i) =>
          seg.type === 'plain'
            ? jsx(
                'div',
                {
                  children: renderFactorySlot('conversation.chat.reasoning.content', {
                    text: seg.text,
                    running: running && i === segments.length - 1,
                  }),
                },
                `p-${i}`
              )
            : jsx(NativeWebTraceRow, { seg }, `w-${i}`)
        ),
      })
    }

    function CompactToast({ sessionId, useCompactToast, clearToast }) {
      const state = useCompactToast((s) => s)
      const toast = state.sessionId === sessionId ? state.toast : null
      const probeRef = React.useRef(null)
      const [anchor, setAnchor] = React.useState(null)
      React.useLayoutEffect(() => {
        setAnchor(probeRef.current?.closest?.('[data-composer-card]') ?? null)
      }, [])
      return jsxs(React.Fragment, {
        children: [
          jsx('span', { ref: probeRef, hidden: true }),
          toast &&
            jsx(P.Toast, {
              key: toast.seq,
              text: toast.text,
              ...(toast.tone === 'success' ? { tone: 'success' } : {}),
              ...(toast.tone === 'error' && P.IconWarningOutlineRegular
                ? { icon: jsx(P.IconWarningOutlineRegular, { size: 16 }) }
                : {}),
              anchor,
              onDone: () => clearToast(toast.seq),
            }),
        ],
      })
    }

    const inject = ['slots', 'locale', 'remote', 'remote.credentials', 'configForms']

    function apply(ctx) {
      const t = ctx.locale.bind(LOCALE_NS)
      ctx.effect(() => {
        if (typeof document === 'undefined') return
        document.querySelector(`style[data-plugin-css=${JSON.stringify(STYLE_ID)}]`)?.remove()
        const tag = document.createElement('style')
        tag.dataset.plugin = 'dsh-web-gemini-enterprise'
        tag.dataset.pluginCss = STYLE_ID
        tag.textContent = CSS
        document.head.appendChild(tag)
        return () => tag.remove()
      }, 'gemini-enterprise-web: styles')
      ctx.effect(
        () =>
          ctx.slots.inject('conversation.chat.reasoning.body', () =>
            ctx.slots.register(
              {
                name: 'conversation.chat.reasoning.body',
                id: 'gemini-enterprise-web-grounding-body',
                priority: 50,
              },
              SearchBrowseReasoningBody
            )
          ),
        'gemini-enterprise-web: grounding reasoning body'
      )
      ctx.effect(
        () => ctx.locale.register(LOCALE_NS, { en, zh: { ...en, ...zh } }),
        'gemini-enterprise-web: dictionaries'
      )
      const card = new GeminiEnterpriseCardController(ctx.configForms.get(SETTINGS_NS), ctx)
      ctx.effect(() => () => card.dispose(), 'gemini-enterprise-web: form subscription')
      ctx.effect(
        () => ctx.remote.$on('credentials/reference-updated', () => card.readCredentials()),
        'gemini-enterprise-web: credential invalidations'
      )
      ctx.effect(
        () =>
          ctx.configForms.whileServed([SETTINGS_NS], () =>
            ctx.slots.inject('settings.section', () =>
              ctx.slots.register(
                {
                  name: 'settings.section',
                  id: 'gemini-enterprise-web',
                  order: 16,
                  label: () => t('title'),
                  locale: LOCALE_NS,
                  inject: () => card.inject(),
                },
                GeminiEnterpriseSection
              )
            )
          ),
        'gemini-enterprise-web: settings section'
      )

      let toastSeq = 0
      const toastStore = createSnapshotStore({ sessionId: null, toast: null })
      const showToast = (sessionId, text, tone = 'info') => {
        toastStore.set({ sessionId, toast: { seq: ++toastSeq, text, tone } })
      }
      const clearToast = (seq) => {
        const prev = toastStore.getSnapshot()
        if (prev.toast?.seq === seq) toastStore.set({ sessionId: null, toast: null })
      }
      ctx.effect(
        () =>
          ctx.slots.inject('conversation.input.overlay', () =>
            ctx.slots.register(
              {
                name: 'conversation.input.overlay',
                id: 'gemini-enterprise-web-compact-toast',
                order: 22,
                locale: LOCALE_NS,
                inject: (sessionId) => ({ sessionId, hooks: { compactToast: toastStore }, clearToast }),
              },
              CompactToast
            )
          ),
        'gemini-enterprise-web: /gecompact toast overlay'
      )

      const openSettingsSection = () => {
        const entry = ctx.slots.entries('sidebar.settings')?.[0]
        const actions = (entry?.store ?? entry?.options?.store)?.create?.()?.actions
        if (typeof actions?.openSection === 'function') return actions.openSection(SETTINGS_NS)
        actions?.open?.()
      }
      ctx.inject(['commandUi'], (scope) => {
        scope.effect(
          () =>
            scope.commandUi.register({
              name: 'geweb',
              label: () => t('cmdLabel'),
              description: () => t('cmdDesc'),
              available: () => true,
              ui: { kind: 'action', run: () => openSettingsSection() },
            }),
          'gemini-enterprise-web: /geweb command'
        )
        const compactingSessions = new Set()
        scope.effect(
          () =>
            scope.commandUi.register({
              name: 'gecompact',
              label: () => t('compactCmdLabel'),
              description: () => t('compactCmdDesc'),
              available: () => true,
              ui: {
                kind: 'action',
                run: (session) => {
                  const sid = session?.sessionId
                  if (!sid || compactingSessions.has(sid)) return
                  compactingSessions.add(sid)
                  showToast(sid, t('compactRunning'), 'info')
                  card
                    .browserRpc('sessionCompact', { compactRequest: { sessionId: sid } })
                    .then((res) => {
                      if (res?.ok) {
                        const fromK = Math.max(1, Math.round((res.prevTokens || 0) / 1000))
                        const toK = Math.max(1, Math.round((res.summaryTokens || 0) / 1000))
                        showToast(sid, `${t('compactDone')} (~${fromK}k → ~${toK}k)`, 'success')
                      } else {
                        showToast(sid, `${t('compactFailed')} ${res?.message || 'error'}`, 'error')
                      }
                    })
                    .catch((err) => showToast(sid, `${t('compactFailed')} ${err?.message || err}`, 'error'))
                    .finally(() => compactingSessions.delete(sid))
                },
              },
            }),
          'gemini-enterprise-web: /gecompact command'
        )
      })
    }

    module.exports = { apply, inject }
    return module.exports
  },
})
