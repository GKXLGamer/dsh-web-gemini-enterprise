// Browser half: the "Gemini Enterprise" section in Settings (More → Settings → Gemini Enterprise).
// Hand-written in the module-loader format DSH's own pages compile to (see dsh-client-ui-settings-web-search),
// so no bundler is needed. API key and cookie are written through DSH's credentials domain and never
// read back; the page only learns whether each is configured. The portal URL is an ordinary setting.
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
    // HttpOnly Google session cookies: without them Google rejects the login.
    const HTTP_ONLY = ['HSID', 'SSID', '__Secure-1PSID']

    /**
     * Reads a DevTools "Copy as cURL" / "Copy as fetch" of any discoveryengine request, or a raw Cookie
     * header. Returns the field values it found.
     */
    function parseImport(input) {
      const s = String(input || '').trim()
      const cookie =
        (s.match(/(?:^|\s)(?:-b|--cookie)\s+'([^']*)'/) ||
          s.match(/(?:^|\s)(?:-b|--cookie)\s+"([^"]*)"/) ||
          s.match(/(?:-H|--header)\s+['"]cookie:\s*([^'"]*)['"]/i) ||
          s.match(/"cookie"\s*:\s*"((?:[^"\\]|\\.)*)"/i))?.[1] ||
        (/(?:^|[;\s])(?:SAPISID|__Secure-3PAPISID)=/.test(s) && !/^(?:curl|fetch)\b/i.test(s)
          ? s.replace(/^cookie:\s*/i, '')
          : undefined)
      const cid = s.match(/configId\\*"\s*:\s*\\*"([\w-]+)/)?.[1]
      const user = s.match(/x-goog-authuser["']?\s*:\s*["']?(\d+)/i)?.[1]
      const origin =
        s.match(/(?:-H|--header)\s+['"](?:origin|referer):\s*(https:\/\/[^/'"\s]+)/i)?.[1] ||
        s.match(/"(?:origin|referer)"\s*:\s*"(https:\/\/[^/"\s]+)/i)?.[1]
      const values = {
        apiKey: s.match(/[?&]key=([\w-]+)/)?.[1],
        cookie,
        portalUrl:
          s.match(PORTAL_RE)?.[0] || (origin && cid && user ? `${origin}/u/${user}/home/cid/${cid}` : undefined),
      }
      const filled = Object.keys(values).filter((f) => typeof values[f] === 'string' && values[f].trim())
      const lacking = values.cookie ? HTTP_ONLY.filter((n) => !new RegExp(`(?:^|;\\s*)${n}=`).test(values.cookie)) : []
      const badKey = Boolean(values.apiKey) && !/^AIza[\w-]{35}$/.test(values.apiKey.trim())
      return { values, filled, lacking, badKey }
    }

    /** Settings namespace = the Loader entry id from cordis.patch.yml. */
    const SETTINGS_NS = 'gemini-enterprise-web'
    const LOCALE_NS = 'settings.geminiEnterpriseWeb'
    /** Secret fields → the Config field naming their credential reference, and its default. */
    const SECRETS = {
      apiKey: { refField: 'apiKeyEnv', fallback: 'GEMINI_ENTERPRISE_WEB_API_KEY' },
      cookie: { refField: 'cookieEnv', fallback: 'GEMINI_ENTERPRISE_WEB_COOKIE' },
    }

    const en = {
      title: 'Gemini Enterprise Web',
      description: 'Use your Gemini Enterprise seat as a model provider.',
      apiKey: 'API key',
      apiKeyHint:
        'The ?key=AIza… value from any discoveryengine request in DevTools. Stored in the credential store, not the settings file. Leave blank to keep the current key.',
      cookie: 'Cookie',
      cookieHint:
        'The Cookie header of a discoveryengine request (DevTools → Network → request → Headers). Stored in the credential store. Replace it when requests fail with AUTH.',
      portalUrl: 'Portal URL',
      portalUrlHint:
        'The full portal URL you open Gemini Enterprise at, e.g. https://<your-portal-host>/u/0/home/cid/<config-id> — the base URL, account index, and config id are read from it.',
      webSearch: 'Native Google Search',
      webSearchHint:
        'Send toolsSpec.webGroundingSpec on every request so Gemini Enterprise can use its built-in Google Search without enabling tenant datastores. Takes effect immediately.',
      set: 'Configured.',
      unset: 'Not configured.',
      overridden: 'Overridden',
      reset: 'Reset to default',
      invalid: 'Invalid value.',
      readOnly: 'This deployment stores settings read-only.',
      unavailable: 'The Gemini Enterprise plugin is not loaded, so it cannot be configured right now.',
      save: 'Save',
      saving: 'Saving…',
      saveFailed: 'The deployment did not accept these values; they were left for you to correct.',
      importTitle: 'Backup: Import from DevTools (cURL / fetch)',
      importHint:
        'In Gemini Enterprise, open DevTools → Network, send a message, right-click any discoveryengine request → Copy as cURL (bash) or Copy as fetch, and paste below. Auto-saves on paste.',
      importPlaceholder: "curl 'https://discoveryengine.clients6.google.com/…' or fetch(…)",
      importButton: 'Fill & Save',
      importFilled: 'Filled:',
      importSaved: 'Saved:',
      importSave: 'Click Save to store them.',
      importNothing: 'Nothing recognised. Paste a DevTools Copy as cURL / fetch request or a raw Cookie header.',
      importLacking: 'The cookie lacks the HttpOnly session cookies Google needs:',
      importLackingFix:
        'Copy the request directly from DevTools → Network (Copy as cURL or Copy as fetch) so HttpOnly cookies are included.',
      importNoKey: 'No API key was found: send one message on the chat page first, then copy again.',
      importBadKey: 'The API key does not look like AIza + 35 characters; Google will likely reject it.',
      backupHint: 'You can also edit API key, Cookie, and Portal URL individually in the form below.',
      cmdLabel: 'Gemini Enterprise Auth',
      cmdDesc: 'Sync Gemini Enterprise auth from browser, or paste cURL / fetch / raw cookie',
      modalTitle: 'Update Gemini Enterprise Auth',
      modalHint:
        'Sync directly from ego-browser / Chrome CDP, or paste a DevTools cURL/fetch or raw Cookie header. Never sent to chat.',
      browserTitle: 'Sign in with Browser',
      browserHint:
        'Reads your portal URL, API key, and all HttpOnly Google cookies over CDP from DSH ego-browser — or from a local Chrome instance started with --remote-debugging-port.',
      browserCdpLabel: 'Optional local Chrome CDP port or URL (leave blank for ego-browser)',
      browserCdpPlaceholder: 'e.g. 9222 or http://127.0.0.1:9222',
      browserSync: 'Sync from Browser',
      browserSyncing: 'Syncing from browser…',
      browserOpen: 'Open Portal in Browser',
      browserSynced: 'Synced from browser:',
      browserNoKeyNote: 'API key not found yet — send one message in the portal tab, then click Sync again.',
      browserError: 'Browser sync failed:',
      browserRpcUnavailable:
        'Host RPC channel is unavailable. Reload the page or use the DevTools cURL/fetch backup below.',
      close: 'Close',
    }
    const zh = {
      title: 'Gemini Enterprise Web',
      description: '将 Gemini Enterprise 席位用作模型提供方。',
      apiKey: 'API Key',
      apiKeyHint:
        '开发者工具中任一 discoveryengine 请求的 ?key=AIza… 值。保存在凭据库中，不写入设置文件。留空表示保持当前密钥。',
      cookie: 'Cookie',
      cookieHint:
        'discoveryengine 请求的 Cookie 请求头（开发者工具 → 网络 → 请求 → 标头）。保存在凭据库中。请求出现 AUTH 错误时请更新。',
      portalUrl: '门户地址',
      portalUrlHint:
        '打开 Gemini Enterprise 的完整地址，例如 https://<your-portal-host>/u/0/home/cid/<config-id>；基础域名、账号序号和配置 ID 均从中读取。',
      webSearch: '原生 Google 搜索',
      webSearchHint:
        '在每次请求中发送 toolsSpec.webGroundingSpec，启用 Gemini Enterprise 内置 Google 搜索（不附带企业数据存储）。保存后立即生效。',
      set: '已配置。',
      unset: '未配置。',
      overridden: '已覆盖',
      reset: '恢复默认',
      invalid: '值无效。',
      readOnly: '本部署的设置为只读。',
      unavailable: 'Gemini Enterprise 插件未加载，暂时无法配置。',
      save: '保存',
      saving: '保存中…',
      saveFailed: '本部署没有接受这些值，已保留供你修改。',
      importTitle: '备用：从开发者工具导入（cURL / fetch）',
      importHint:
        '在 Gemini Enterprise 中打开开发者工具 → 网络，发送一条消息，右键任意 discoveryengine 请求 → 复制为 cURL (bash) 或复制为 fetch 并粘贴到下方，粘贴后自动保存。',
      importPlaceholder: "curl 'https://discoveryengine.clients6.google.com/…' 或 fetch(…)",
      importButton: '填入并保存',
      importFilled: '已填入：',
      importSaved: '已保存：',
      importSave: '点击保存以存储。',
      importNothing: '无法识别。请粘贴开发者工具复制的 cURL / fetch 请求或原始 Cookie 请求头。',
      importLacking: 'Cookie 缺少 Google 需要的 HttpOnly 会话 Cookie：',
      importLackingFix: '请直接从开发者工具 → 网络中使用“复制为 cURL / fetch”，以包含 HttpOnly Cookie。',
      importNoKey: '未找到 API Key：请先在对话页面发送一条消息，再重新复制。',
      importBadKey: 'API Key 的格式不是 AIza + 35 个字符，Google 很可能会拒绝。',
      backupHint: '也可以在下方表单中单独填写 API Key、Cookie 和门户地址。',
      cmdLabel: 'Gemini Enterprise 认证',
      cmdDesc: '从浏览器一键同步凭据，或粘贴 cURL / fetch / 原始 Cookie',
      modalTitle: '更新 Gemini Enterprise 凭据',
      modalHint:
        '直接从 ego-browser / Chrome CDP 同步，或粘贴开发者工具 cURL/fetch 或原始 Cookie。不会发送到对话记录。',
      browserTitle: '浏览器一键登录',
      browserHint:
        '通过 CDP 直接从 DSH 的 ego-browser 或本地开启 --remote-debugging-port 的 Chrome 读取门户地址、API Key 和完整 HttpOnly Cookie。',
      browserCdpLabel: '可选：本地 Chrome CDP 端口或地址（留空则自动使用 ego-browser）',
      browserCdpPlaceholder: '例如 9222 或 http://127.0.0.1:9222',
      browserSync: '从浏览器同步',
      browserSyncing: '正在从浏览器同步…',
      browserOpen: '在浏览器中打开门户',
      browserSynced: '已从浏览器同步：',
      browserNoKeyNote: '暂未检测到 API Key——请在门户对话中发送一条消息后再次点击同步。',
      browserError: '浏览器同步失败：',
      browserRpcUnavailable: 'Host RPC 通道不可用，请刷新页面或使用下方 cURL/fetch 备用导入。',
      close: '关闭',
    }

    /** Bridges the plugin's settings scope and the credentials domain onto the page. */
    class GeminiEnterpriseCardController {
      constructor(scope, ctx) {
        this.scope = scope
        this.ctx = ctx
        this.creds = { apiKey: { configured: false, writable: true }, cookie: { configured: false, writable: true } }
        this.form = new P.SettingsFormModel(
          scope,
          [
            P.settingsTextField('portalUrl'),
            {
              field: 'webSearch',
              format: (value) => (value === false ? 'false' : 'true'),
              parse: (text) => (text === 'false' ? { kind: 'set', value: false } : { kind: 'set', value: true }),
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

      /** The credential reference the settings name for one secret field. */
      ref(field) {
        const declared = this.scope.getSnapshot().value?.[SECRETS[field].refField]
        return typeof declared === 'string' && declared.length > 0 ? declared : SECRETS[field].fallback
      }

      projection() {
        return {
          ...this.form.shell(),
          portalUrl: this.form.field('portalUrl'),
          webSearch: this.form.field('webSearch'),
          apiKey: this.form.field('apiKey'),
          cookie: this.form.field('cookie'),
          apiKeyState: this.creds.apiKey,
          cookieState: this.creds.cookie,
        }
      }

      /** Ask the Host whether each secret is configured (never its value). */
      async readCredentials() {
        const fields = Object.keys(SECRETS)
        let response
        // Called fire-and-forget from subscriptions: a dropped connection must not become an unhandled rejection.
        try {
          response = await this.ctx.remote.credentials.describe(fields.map((f) => this.ref(f)))
        } catch {
          return
        }
        if (!response?.ok) return
        for (const f of fields) {
          const view = response.value[this.ref(f)]
          this.creds[f] = { configured: view?.configured ?? false, writable: view?.writable ?? true }
        }
        this.store.set(this.projection())
      }

      /** Write one staged secret into the credential store, then re-read its state. */
      async writeSecret(field, value) {
        await this.ctx.remote.credentials.set(this.ref(field), value)
        await this.readCredentials()
        return this.creds[field].configured
      }

      /** Call geminiEnterpriseWeb/browserSync over DSH's Typert RPC channel (secrets stay server-side). */
      async syncFromBrowser(syncRequest = {}) {
        const connection = this.ctx.get('connection')
        if (!connection?.rpc || typeof connection.rpc.call !== 'function') {
          return { ok: false, code: 'RPC_UNAVAILABLE' }
        }
        const result = await connection.rpc.call('/api', 'geminiEnterpriseWeb/browserSync', {
          args: { syncRequest },
        })
        if (!result || result.ok !== true) {
          return { ok: false, message: result?.error?.message || 'RPC call failed' }
        }
        return result.value
      }

      inject() {
        return {
          hooks: { geminiEnterpriseWebCard: this.store },
          edit: (field, text) => {
            this.form.actions().edit(field, text)
          },
          resetField: (field) => {
            this.form.actions().resetField(field)
          },
          save: () => this.form.save(),
          discard: () => {
            this.form.actions().discard()
          },
          refreshCredentials: () => {
            this.readCredentials()
          },
          syncFromBrowser: (req) => this.syncFromBrowser(req),
        }
      }

      dispose() {
        for (const off of this.unsubscribe) off()
        this.form.dispose()
      }
    }

    function secretField(props, s, field, id) {
      const t = props.t
      const state = s[`${field}State`]
      return jsx(P.SettingsSecretField, {
        id,
        label: t(field),
        hint: t(`${field}Hint`),
        disabled: !state.writable || s.saving,
        text: s[field].text,
        configured: state.configured,
        stateLabel: state.configured ? t('set') : t('unset'),
        onEdit: (text) => {
          props.edit(field, text)
        },
      })
    }

    /** The settings form body. */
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
            onEdit: (text) => {
              props.edit('portalUrl', text)
            },
            onReset: () => {
              props.resetField('portalUrl')
            },
          }),
          jsxs('div', {
            style: { display: 'flex', flexDirection: 'column', gap: 4, padding: '8px 0' },
            children: [
              jsxs('label', {
                htmlFor: 'plugin-config-gemini-enterprise-web-web-search',
                style: {
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 8,
                  fontSize: 13,
                  fontWeight: 500,
                  cursor: !s.writable || s.saving ? 'default' : 'pointer',
                },
                children: [
                  jsx('input', {
                    id: 'plugin-config-gemini-enterprise-web-web-search',
                    type: 'checkbox',
                    checked: s.webSearch.text !== 'false',
                    disabled: !s.writable || s.saving,
                    onChange: (e) => {
                      props.edit('webSearch', e.target.checked ? 'true' : 'false')
                    },
                  }),
                  t('webSearch'),
                ],
              }),
              jsx('div', {
                style: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' },
                children: t('webSearchHint'),
              }),
            ],
          }),
        ],
      })
    }

    const BUTTON = {
      padding: '5px 12px',
      fontSize: 13,
      borderRadius: 6,
      border: '1px solid currentColor',
      background: 'transparent',
      color: 'inherit',
      cursor: 'pointer',
      textDecoration: 'none',
    }

    /** Paste box that fills and auto-saves the form. */
    function ImportBox(props) {
      const { t } = props
      const s = props.useGeminiEnterpriseWebCard((snapshot) => snapshot)
      const busy = !s.writable || s.saving
      const [text, setText] = React.useState('')
      const [msg, setMsg] = React.useState('')
      const applyImport = (raw) => {
        if (busy) return false
        const r = parseImport(raw)
        if (!r.filled.length) {
          setMsg(t('importNothing'))
          return false
        }
        for (const f of r.filled) props.edit(f, r.values[f].trim())
        const names = r.filled.map((f) => t(f)).join(', ')
        const warnings = [
          r.filled.includes('apiKey') ? '' : t('importNoKey'),
          r.badKey ? t('importBadKey') : '',
          r.lacking.length ? `${t('importLacking')} ${r.lacking.join(', ')}. ${t('importLackingFix')}` : '',
        ].filter(Boolean)
        if (!r.badKey && !r.lacking.length) {
          setMsg(t('saving'))
          Promise.resolve(props.save()).then(
            (ok) => {
              if (ok === false) {
                setMsg(t('saveFailed'))
                return
              }
              setText('')
              setMsg([`${t('importSaved')} ${names}.`, ...warnings].join(' '))
            },
            () => {
              setMsg(t('saveFailed'))
            }
          )
        } else {
          setText('')
          setMsg([`${t('importFilled')} ${names}. ${t('importSave')}`, ...warnings].join(' '))
        }
        return true
      }
      const onPaste = (e) => {
        if (busy) return
        const pasted = e.clipboardData?.getData('text') || ''
        if (pasted.trim() && applyImport(pasted)) e.preventDefault()
      }
      return jsxs('div', {
        style: { display: 'flex', flexDirection: 'column', gap: 8 },
        children: [
          jsx('div', { style: { fontSize: 14, fontWeight: 600 }, children: t('importTitle') }),
          jsx('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' }, children: t('importHint') }),
          jsx('textarea', {
            id: 'plugin-config-gemini-enterprise-web-import',
            rows: 2,
            value: text,
            placeholder: t('importPlaceholder'),
            disabled: busy,
            spellCheck: false,
            autoComplete: 'off',
            style: {
              width: '100%',
              fontFamily: 'monospace',
              fontSize: 12,
              resize: 'vertical',
              background: 'transparent',
              color: 'inherit',
            },
            onPaste,
            onChange: (e) => {
              setText(e.target.value)
            },
          }),
          jsx('div', {
            children: jsx('button', {
              type: 'button',
              style: BUTTON,
              disabled: busy || !text.trim(),
              onClick: () => {
                applyImport(text)
              },
              children: t('importButton'),
            }),
          }),
          jsx('div', {
            style: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' },
            children: msg || t('backupHint'),
          }),
        ],
      })
    }

    async function runBrowserSync(props, t, { cdpUrl = '', openIfMissing = false } = {}) {
      const data = await props.syncFromBrowser?.({ cdpUrl: cdpUrl.trim(), openIfMissing })
      if (!data) return { ok: false, message: t('browserRpcUnavailable') }
      if (!data.ok) {
        if (data.code === 'RPC_UNAVAILABLE') return { ok: false, message: t('browserRpcUnavailable') }
        return { ok: false, message: data.message || t('browserError') }
      }
      if (data.portalUrl) {
        props.edit('portalUrl', data.portalUrl)
        await Promise.resolve(props.save()).catch(() => {})
      }
      props.refreshCredentials?.()
      const parts = [
        data.savedApiKey ? t('apiKey') : '',
        data.savedCookie ? `${t('cookie')} (${data.cookieCount})` : '',
        data.portalUrl ? t('portalUrl') : '',
      ].filter(Boolean)
      const summary = [
        `${t('browserSynced')} ${parts.join(', ')}${data.source ? ` [${data.source}]` : ''}.`,
        data.savedApiKey ? '' : t('browserNoKeyNote'),
      ]
        .filter(Boolean)
        .join(' ')
      return { ok: true, message: summary }
    }

    /** One-click credential sync via DSH's ego-browser or a local Chrome CDP endpoint. */
    function BrowserAuthBox(props) {
      const { t } = props
      const s = props.useGeminiEnterpriseWebCard((snapshot) => snapshot)
      const [cdpUrl, setCdpUrl] = React.useState('')
      const [syncing, setSyncing] = React.useState(false)
      const [msg, setMsg] = React.useState('')
      const busy = !s.writable || s.saving || syncing
      const trigger = async (openIfMissing) => {
        if (busy) return
        setSyncing(true)
        setMsg(t('browserSyncing'))
        try {
          const r = await runBrowserSync(props, t, { cdpUrl, openIfMissing })
          setMsg(r.message)
        } catch (err) {
          setMsg(`${t('browserError')} ${err?.message || err}`)
        } finally {
          setSyncing(false)
        }
      }
      return jsxs('div', {
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          padding: 12,
          borderRadius: 8,
          border: '1px solid var(--dsw-alias-border-l2)',
        },
        children: [
          jsx('div', { style: { fontSize: 14, fontWeight: 600 }, children: t('browserTitle') }),
          jsx('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' }, children: t('browserHint') }),
          jsxs('label', {
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
              fontSize: 12,
              color: 'var(--dsw-alias-label-tertiary)',
            },
            children: [
              t('browserCdpLabel'),
              jsx('input', {
                type: 'text',
                value: cdpUrl,
                placeholder: t('browserCdpPlaceholder'),
                disabled: busy,
                spellCheck: false,
                autoComplete: 'off',
                style: {
                  width: '100%',
                  maxWidth: 360,
                  fontFamily: 'monospace',
                  fontSize: 12,
                  padding: '5px 8px',
                  borderRadius: 6,
                  border: '1px solid var(--dsw-alias-border-l2)',
                  background: 'transparent',
                  color: 'var(--dsw-alias-label-primary)',
                  boxSizing: 'border-box',
                },
                onChange: (e) => {
                  setCdpUrl(e.target.value)
                },
              }),
            ],
          }),
          jsxs('div', {
            style: { display: 'flex', flexWrap: 'wrap', gap: 8 },
            children: [
              jsx('button', {
                type: 'button',
                style: BUTTON,
                disabled: busy,
                onClick: () => {
                  trigger(false)
                },
                children: syncing ? t('browserSyncing') : t('browserSync'),
              }),
              jsx('button', {
                type: 'button',
                style: BUTTON,
                disabled: busy,
                onClick: () => {
                  trigger(true)
                },
                children: t('browserOpen'),
              }),
            ],
          }),
          msg && jsx('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' }, children: msg }),
        ],
      })
    }

    /** Settings → Gemini Enterprise: heading + intro like the built-in sections, then the form. */
    function GeminiEnterpriseSection(props) {
      const { t } = props
      return jsxs('div', {
        style: {
          maxWidth: 760,
          color: 'var(--dsw-alias-label-primary)',
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
        },
        children: [
          jsx('h2', { style: { margin: 0, fontSize: 18, fontWeight: 600 }, children: t('title') }),
          jsx('p', {
            style: { margin: 0, fontSize: 13, color: 'var(--dsw-alias-label-tertiary)' },
            children: t('description'),
          }),
          jsx(BrowserAuthBox, props),
          jsx(ImportBox, props),
          jsx(GeminiEnterpriseCard, props),
        ],
      })
    }

    /** Modal + Toast triggered by the /gecookie slash command so secrets never enter chat history. */
    function CookieDialog(props) {
      const { t, sessionId, useWebCookieDialog, useGeminiEnterpriseWebCard, closeDialog, clearToast } = props
      const dlg = useWebCookieDialog((snapshot) => snapshot)
      const s = useGeminiEnterpriseWebCard((snapshot) => snapshot)
      const open = dlg.openSession === sessionId
      const toast = dlg.toastSession === sessionId ? dlg.toast : null
      const busy = !s.writable || s.saving
      const [text, setText] = React.useState('')
      const [msg, setMsg] = React.useState('')
      const [saving, setSaving] = React.useState(false)
      const probeRef = React.useRef(null)
      const inputRef = React.useRef(null)
      const [anchor, setAnchor] = React.useState(null)

      React.useLayoutEffect(() => {
        setAnchor(probeRef.current?.closest?.('[data-composer-card]') ?? null)
      }, [])
      React.useEffect(() => {
        if (open) {
          setText('')
          setMsg('')
          setSaving(false)
          setTimeout(() => {
            inputRef.current?.focus?.()
          }, 0)
        }
      }, [open])
      React.useEffect(
        () => () => {
          if (toast) clearToast(toast.seq)
        },
        [toast, clearToast]
      )

      const submit = (raw, allowWarnings = false) => {
        if (busy || saving) return false
        const r = parseImport(raw)
        if (!r.filled.length) {
          setMsg(t('importNothing'))
          return false
        }
        const names = r.filled.map((f) => t(f)).join(', ')
        const warnings = [
          r.filled.includes('apiKey') || (r.filled.length === 1 && r.filled[0] === 'cookie') ? '' : t('importNoKey'),
          r.badKey ? t('importBadKey') : '',
          r.lacking.length ? `${t('importLacking')} ${r.lacking.join(', ')}. ${t('importLackingFix')}` : '',
        ].filter(Boolean)
        if (!allowWarnings && (r.badKey || r.lacking.length)) {
          setText(raw)
          setMsg([`${t('importFilled')} ${names}.`, ...warnings].join(' '))
          return true
        }
        for (const f of r.filled) props.edit(f, r.values[f].trim())
        setSaving(true)
        setMsg(t('saving'))
        Promise.resolve(props.save()).then(
          (ok) => {
            setSaving(false)
            if (ok === false) {
              setMsg(t('saveFailed'))
              return
            }
            setText('')
            setMsg('')
            closeDialog(sessionId, [`${t('importSaved')} ${names}.`, ...warnings].join(' '))
          },
          () => {
            setSaving(false)
            setMsg(t('saveFailed'))
          }
        )
        return true
      }

      const onPaste = (e) => {
        if (busy || saving) return
        const pasted = e.clipboardData?.getData('text') || ''
        if (pasted.trim() && submit(pasted, false)) e.preventDefault()
      }

      return jsxs(React.Fragment, {
        children: [
          jsx('span', { ref: probeRef, hidden: true }),
          toast &&
            jsx(P.Toast, {
              key: toast.seq,
              text: toast.text,
              tone: 'success',
              anchor,
              onDone: () => {
                clearToast(toast.seq)
              },
            }),
          jsx(P.Modal, {
            open,
            title: t('modalTitle'),
            closeLabel: t('close'),
            onClose: () => {
              if (!saving) closeDialog(sessionId)
            },
            footer: jsxs('div', {
              style: { display: 'flex', gap: 8 },
              children: [
                jsx(P.Button, {
                  variant: 'secondary',
                  disabled: busy || saving,
                  onClick: async () => {
                    setSaving(true)
                    setMsg(t('browserSyncing'))
                    try {
                      const r = await runBrowserSync(props, t, { openIfMissing: true })
                      setSaving(false)
                      if (r.ok) {
                        setText('')
                        setMsg('')
                        closeDialog(sessionId, r.message)
                      } else {
                        setMsg(r.message)
                      }
                    } catch (err) {
                      setSaving(false)
                      setMsg(`${t('browserError')} ${err?.message || err}`)
                    }
                  },
                  children: t('browserSync'),
                }),
                jsx(P.Button, {
                  variant: 'primary',
                  disabled: busy || saving || !text.trim(),
                  onClick: () => {
                    submit(text, true)
                  },
                  children: saving ? t('saving') : t('save'),
                }),
              ],
            }),
            children: jsxs('div', {
              style: { display: 'flex', flexDirection: 'column', gap: 10, minWidth: 320 },
              children: [
                jsx('div', {
                  style: { fontSize: 13, color: 'var(--dsw-alias-label-tertiary)' },
                  children: t('modalHint'),
                }),
                jsx('textarea', {
                  ref: inputRef,
                  rows: 3,
                  value: text,
                  placeholder: t('importPlaceholder'),
                  disabled: busy || saving,
                  spellCheck: false,
                  autoComplete: 'off',
                  style: {
                    width: '100%',
                    boxSizing: 'border-box',
                    fontFamily: 'monospace',
                    fontSize: 12,
                    padding: '8px 10px',
                    borderRadius: 8,
                    border: '1px solid var(--dsw-alias-border-l4)',
                    background: 'var(--dsw-alias-bg-layer-1)',
                    color: 'inherit',
                    resize: 'vertical',
                  },
                  onPaste,
                  onChange: (e) => {
                    setText(e.target.value)
                  },
                  onKeyDown: (e) => {
                    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && text.trim()) {
                      e.preventDefault()
                      submit(text, true)
                    }
                  },
                }),
                msg && jsx('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' }, children: msg }),
              ],
            }),
          }),
        ],
      })
    }

    // ---- Native DisclosureRow + WebBlock rendering (exact dsh-free-search / web_search style) ----
    const GROUNDING_CSS_ID = 'dsh-web-gemini-enterprise/web-tool-rows'
    const GROUNDING_CSS = [
      '.ge-trace{display:flex;flex-direction:column;gap:4px}',
      '.ge-web-sep{flex:none;width:2px;height:2px;border-radius:1px;margin:0 8px;background:var(--dsw-alias-label-caption)}',
      '.ge-web-summary{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(24px + var(--dsh-content-font-delta,0px))}',
      '.ge-web-link{color:inherit;text-decoration:underline;text-decoration-style:dotted;text-decoration-color:var(--dsw-alias-label-caption);text-underline-offset:2px}',
      '.ge-web-link:hover{color:var(--dsw-alias-label-primary);text-decoration-style:solid}',
      '.ge-web-body-wrap{padding-top:4px}',
    ].join('')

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

    function ensureGroundingStyles() {
      if (typeof document === 'undefined') return
      if (document.querySelector(`style[data-plugin-css=${JSON.stringify(GROUNDING_CSS_ID)}]`)) return
      const tag = document.createElement('style')
      tag.dataset.plugin = 'dsh-web-gemini-enterprise'
      tag.dataset.pluginCss = GROUNDING_CSS_ID
      tag.textContent = GROUNDING_CSS
      document.head.appendChild(tag)
    }

    function parseSourceBullets(lines) {
      const sources = []
      for (const line of lines) {
        const m = line.match(/^-\s*\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)(?:\s*[—–-]\s*(.+))?$/)
        if (m) {
          sources.push({ title: m[1].trim(), url: m[2].trim(), ...(m[3] ? { snippet: m[3].trim() } : {}) })
        }
      }
      return sources
    }

    function parseInlineLinks(raw) {
      const sources = []
      const re = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g
      let m
      while ((m = re.exec(raw)) !== null) {
        sources.push({ title: m[1].trim(), url: m[2].trim() })
      }
      return sources
    }

    function classifyGroundingParagraph(block) {
      const lines = block
        .trim()
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
      const head = lines[0] || ''
      if (head.startsWith('Web search · ')) {
        const summary = head.slice('Web search · '.length).trim()
        const sources = parseSourceBullets(lines.slice(1))
        return { kind: 'search', title: 'Web search', summary, sources }
      }
      if (head.startsWith('Web fetch · ')) {
        const raw = head.slice('Web fetch · '.length).trim()
        const sources = parseInlineLinks(raw)
        return { kind: 'fetch', title: 'Web fetch', summary: sources[0]?.url || raw, sources }
      }
      if (head.startsWith('Web sources · ')) {
        const raw = head.slice('Web sources · '.length).trim()
        const sources = parseInlineLinks(raw)
        return { kind: 'search', title: 'Web search', summary: `${sources.length} sources`, sources }
      }
      return null
    }

    function NativeWebTraceRow({ seg }) {
      const [open, setOpen] = React.useState(false)
      const Icon = seg.kind === 'fetch' ? P.IconBrowseOutlineRegular : P.IconGlobeOutlineRegular
      const iconEl = Icon
        ? jsx(Icon, { size: 14 })
        : jsx('svg', {
            width: 14,
            height: 14,
            'aria-hidden': 'true',
            children: jsx('use', {
              href: seg.kind === 'fetch' ? '#dsw-icon-browse-outline-regular' : '#dsw-icon-globe-outline-regular',
            }),
          })
      const hasCard = seg.kind === 'search' && seg.sources.length > 0 && typeof P.WebBlock === 'function'
      const firstUrl = seg.kind === 'fetch' ? seg.sources[0]?.url : undefined
      const collapsedContent = jsxs(React.Fragment, {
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
      })
      if (typeof P.DisclosureRow === 'function') {
        return jsx(P.DisclosureRow, {
          icon: iconEl,
          title: seg.title,
          running: false,
          open,
          expandable: hasCard,
          expandOnRowClick: hasCard,
          keepContentWhenOpen: true,
          onToggle: hasCard ? () => setOpen((v) => !v) : undefined,
          collapsedContent,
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
      // Fallback if DisclosureRow isn't exported
      return jsxs('div', {
        style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '13px', lineHeight: '24px' },
        children: [iconEl, jsx('span', { children: seg.title }), collapsedContent],
      })
    }

    function SearchBrowseReasoningBody({ text, running, renderFactorySlot }) {
      const hasMarkers =
        typeof text === 'string' &&
        (text.includes('Web search · ') || text.includes('Web fetch · ') || text.includes('Web sources · '))
      if (!hasMarkers) return renderFactorySlot('conversation.chat.reasoning.content', { text, running })
      const paragraphs = text.split(/\n{2,}/)
      const segments = []
      let plain = []
      const flushPlain = () => {
        if (!plain.length) return
        segments.push({ type: 'plain', text: plain.join('\n\n') })
        plain = []
      }
      for (const p of paragraphs) {
        const hit = classifyGroundingParagraph(p)
        if (hit) {
          flushPlain()
          segments.push({ type: 'web', ...hit })
        } else plain.push(p)
      }
      flushPlain()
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

    const inject = ['slots', 'locale', 'remote', 'remote.credentials', 'configForms']

    function apply(ctx) {
      ensureGroundingStyles()
      const t = ctx.locale.bind(LOCALE_NS)
      // Render native Google Search / Browse steps as distinct styled cards inside reasoning blocks.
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
        'gemini-enterprise: grounding reasoning body'
      )
      ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh, en }), 'gemini-enterprise: dictionaries')
      const card = new GeminiEnterpriseCardController(ctx.configForms.get(SETTINGS_NS), ctx)
      ctx.effect(
        () => () => {
          card.dispose()
        },
        'gemini-enterprise: form subscription'
      )
      ctx.effect(
        () =>
          ctx.remote.$on('credentials/reference-updated', () => {
            card.readCredentials()
          }),
        'gemini-enterprise: credential invalidations'
      )
      // A section of its own in Settings (More → Settings), next to General / Models / Built-in plugins.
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
        'gemini-enterprise: settings section'
      )

      // /gecookie slash command: opens a secure modal right over the composer without putting secrets in chat.
      let toastSeq = 0
      const dialogStore = createSnapshotStore({ openSession: null, toastSession: null, toast: null })
      const openDialog = (sessionId) => {
        dialogStore.set({ ...dialogStore.getSnapshot(), openSession: sessionId })
      }
      const closeDialog = (sessionId, toastText) => {
        const prev = dialogStore.getSnapshot()
        dialogStore.set({
          openSession: prev.openSession === sessionId ? null : prev.openSession,
          toastSession: toastText ? sessionId : prev.toastSession,
          toast: toastText ? { seq: ++toastSeq, text: toastText } : prev.toast,
        })
      }
      const clearToast = (seq) => {
        const prev = dialogStore.getSnapshot()
        if (prev.toast?.seq === seq) dialogStore.set({ ...prev, toastSession: null, toast: null })
      }
      ctx.effect(
        () =>
          ctx.configForms.whileServed([SETTINGS_NS], () =>
            ctx.slots.inject('conversation.input.overlay', () =>
              ctx.slots.register(
                {
                  name: 'conversation.input.overlay',
                  id: 'gemini-enterprise-web-cookie-dialog',
                  order: 20,
                  locale: LOCALE_NS,
                  inject: (sessionId) => {
                    const ci = card.inject()
                    return {
                      ...ci,
                      sessionId,
                      hooks: { ...ci.hooks, webCookieDialog: dialogStore },
                      closeDialog,
                      clearToast,
                    }
                  },
                },
                CookieDialog
              )
            )
          ),
        'gemini-enterprise: /gecookie dialog overlay'
      )
      ctx.inject(['commandUi'], (scope) => {
        scope.effect(
          () =>
            scope.commandUi.register({
              name: 'gewebcookie',
              label: () => t('cmdLabel'),
              description: () => t('cmdDesc'),
              available: () => true,
              ui: {
                kind: 'action',
                run: (session) => {
                  openDialog(session.sessionId)
                },
              },
            }),
          'gemini-enterprise: /gecookie command'
        )
      })
    }

    module.exports = { apply, inject, NS: LOCALE_NS, parseImport }
    return module.exports
  },
})
