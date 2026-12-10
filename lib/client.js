// Browser half: the "Gemini Enterprise Web" section in Settings (More → Settings → Gemini Enterprise Web).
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
     * Reads a DevTools "Copy as cURL (bash)" of any discoveryengine request, or a raw Cookie
     * header. Returns the field values it found.
     */
    function parseImport(input) {
      const s = String(input || '').trim()
      const unescapeAnsiC = (v) => v.replace(/\\'/g, "'").replace(/\\\\/g, '\\')
      const ansiCookie =
        s.match(/(?:^|\s)(?:-b|--cookie)\s+\$'((?:[^'\\]|\\.)*)'/)?.[1] ||
        s.match(/(?:-H|--header)\s+\$'cookie:\s*((?:[^'\\]|\\.)*)'/i)?.[1]
      const cookie =
        (ansiCookie !== undefined ? unescapeAnsiC(ansiCookie) : undefined) ||
        (s.match(/(?:^|\s)(?:-b|--cookie)\s+'([^']*)'/) ||
          s.match(/(?:^|\s)(?:-b|--cookie)\s+"((?:[^"\\]|\\.)*)"/) ||
          s.match(/(?:-H|--header)\s+'cookie:\s*([^']*)'/i) ||
          s.match(/(?:-H|--header)\s+"cookie:\s*((?:[^"\\]|\\.)*)"/i) ||
          s.match(/"cookie"\s*:\s*"((?:[^"\\]|\\.)*)"/i))?.[1] ||
        (/(?:^|[;\s])(?:SAPISID|__Secure-3PAPISID)=/.test(s) && !/^(?:curl|fetch)\b/i.test(s)
          ? s.replace(/^cookie:\s*/i, '')
          : undefined)
      const cid = s.match(/configId\\*"\s*:\s*\\*"([\w-]+)/)?.[1]
      const user = s.match(/x-goog-authuser["']?\s*:\s*["']?(\d+)/i)?.[1] ?? '0'
      const origin =
        s.match(/(?:-H|--header)\s+['"](?:origin|referer):\s*(https:\/\/[^/'"\s]+)/i)?.[1] ||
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
        'The ?key=AIza... value from a discoveryengine request in DevTools. Stored in the credential store, not the settings file. Leave blank to keep the current key.',
      cookie: 'Cookie',
      cookieHint:
        'The Cookie header of a discoveryengine request from DevTools Network Headers. Stored in the credential store. Replace it when requests fail with AUTH.',
      portalUrl: 'Portal URL',
      portalUrlHint:
        'Your full Gemini Enterprise portal URL, for example https://<your-portal-host>/u/0/home/cid/<config-id>. The plugin reads the base URL, account index, and config id from it.',
      webSearch: 'Native Google Search',
      webSearchHint:
        'Send toolsSpec.webGroundingSpec on every request so Gemini Enterprise uses built-in Google Search without tenant datastores. Takes effect immediately.',
      set: 'Configured.',
      unset: 'Not configured.',
      overridden: 'Overridden',
      reset: 'Reset to default',
      invalid: 'Invalid value.',
      readOnly: 'This deployment stores settings read-only.',
      unavailable: 'The Gemini Enterprise Web plugin is not loaded, so it cannot be configured right now.',
      save: 'Save',
      saving: 'Saving...',
      saveFailed: 'The deployment did not accept these values. Your edits were kept.',
      importTitle: 'Copy as cURL (bash)',
      importHint:
        'In your portal, open DevTools Network, send a message, right-click any discoveryengine request, choose Copy as cURL (bash), and paste below. Saves on paste.',
      importPlaceholder: "curl 'https://discoveryengine.clients6.google.com/...' -b '...'",
      importButton: 'Fill and Save',
      importFilled: 'Filled:',
      importSaved: 'Saved:',
      importSave: 'Click Save to store them.',
      importNothing: 'Nothing recognised. Paste a DevTools Copy as cURL (bash) command or a raw Cookie header.',
      importLacking: 'The cookie lacks the HttpOnly session cookies Google needs:',
      importLackingFix:
        'Copy the request from DevTools Network using Copy as cURL (bash) so HttpOnly cookies are included.',
      importNoKey: 'No API key found. Send one message on the chat page first, then copy again.',
      importBadKey: 'The API key does not match the 39-character AIza format. Google will reject it.',
      backupSummary: 'Backup: Copy as cURL (bash) and manual settings',
      backupHint: 'You can also edit the API key, Cookie, and Portal URL fields below.',
      cmdLabel: 'Gemini Enterprise Web',
      cmdDesc: 'Open Gemini Enterprise Web browser login and settings',
      browserUrlPlaceholder: 'Enter your Gemini Enterprise portal URL (https://<host>/...)',
      browserGo: 'Open',
      browserClose: 'Close',
      browserStarting: 'Starting browser...',
      browserEmpty:
        'Enter your Gemini Enterprise portal URL above and click Open. Sign in and your cookies and API key will save.',
      browserStatusConnected: 'Signed in',
      browserStatusUnset: 'Not signed in',
      browserCaptured: 'Signed in. Credentials saved.',
      browserNoKeyNote: 'Send one message in the chat to capture the API key.',
      browserError: 'Browser error:',
      browserRpcUnavailable:
        'Embedded browser RPC is unavailable. Reload the page or expand the cURL (bash) backup below.',
      close: 'Close',
    }
    const zh = {
      title: 'Gemini Enterprise Web',
      description: '将 Gemini Enterprise 席位用作模型提供方。',
      apiKey: 'API Key',
      apiKeyHint:
        '开发者工具中任一 discoveryengine 请求的 ?key=AIza... 值。保存在凭据库中，不写入设置文件。留空则保留当前密钥。',
      cookie: 'Cookie',
      cookieHint:
        '开发者工具网络面板中 discoveryengine 请求的 Cookie 请求头。保存在凭据库中。请求出现 AUTH 错误时更新。',
      portalUrl: '门户地址',
      portalUrlHint:
        'Gemini Enterprise 完整地址，例如 https://<your-portal-host>/u/0/home/cid/<config-id>。插件从中读取基础域名、账号序号和配置 ID。',
      webSearch: '原生 Google 搜索',
      webSearchHint:
        '在每次请求中发送 toolsSpec.webGroundingSpec，启用 Gemini Enterprise 内置 Google 搜索，不附带企业数据存储。保存后立即生效。',
      set: '已配置。',
      unset: '未配置。',
      overridden: '已覆盖',
      reset: '恢复默认',
      invalid: '值无效。',
      readOnly: '本部署的设置为只读。',
      unavailable: 'Gemini Enterprise Web 插件未加载，暂时无法配置。',
      save: '保存',
      saving: '保存中...',
      saveFailed: '本部署没有接受这些值，已保留你的修改。',
      importTitle: '复制为 cURL (bash)',
      importHint:
        '在门户页面打开开发者工具网络面板，发送一条消息，右键任意 discoveryengine 请求，选择“复制为 cURL (bash)”并粘贴到下方。粘贴后自动保存。',
      importPlaceholder: "curl 'https://discoveryengine.clients6.google.com/...' -b '...'",
      importButton: '填入并保存',
      importFilled: '已填入：',
      importSaved: '已保存：',
      importSave: '点击保存以存储。',
      importNothing: '无法识别。请粘贴开发者工具的“复制为 cURL (bash)”命令或原始 Cookie 请求头。',
      importLacking: 'Cookie 缺少 Google 需要的 HttpOnly 会话 Cookie：',
      importLackingFix: '请从开发者工具网络面板使用“复制为 cURL (bash)”，以包含 HttpOnly Cookie。',
      importNoKey: '未找到 API Key。请先在对话页面发送一条消息，再重新复制。',
      importBadKey: 'API Key 不符合 39 位 AIza 格式，Google 会拒绝。',
      backupSummary: '备用：复制为 cURL (bash) 与手动设置',
      backupHint: '也可以在下方分别编辑 API Key、Cookie 和门户地址。',
      cmdLabel: 'Gemini Enterprise Web',
      cmdDesc: '打开 Gemini Enterprise Web 浏览器登录与设置页',
      browserUrlPlaceholder: '输入你的 Gemini Enterprise 门户地址 (https://<host>/...)',
      browserGo: '打开',
      browserClose: '关闭',
      browserStarting: '正在启动浏览器...',
      browserEmpty: '在上方输入你的 Gemini Enterprise 门户地址并点击打开。登录后会保存 Cookie 与 API Key。',
      browserStatusConnected: '已登录',
      browserStatusUnset: '未登录',
      browserCaptured: '已登录，凭据已保存。',
      browserNoKeyNote: '请在对话中发送一条消息以捕获 API Key。',
      browserError: '浏览器错误：',
      browserRpcUnavailable: '内嵌浏览器 RPC 不可用，请刷新页面或展开下方 cURL (bash) 备用选项。',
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

      /** Call one geminiEnterpriseWeb/* Typert RPC endpoint (secrets stay server-side). */
      async browserRpc(endpoint, args = {}) {
        const connection = this.ctx.get('connection')
        if (!connection?.rpc || typeof connection.rpc.call !== 'function') {
          return { ok: false, code: 'RPC_UNAVAILABLE' }
        }
        const result = await connection.rpc.call('/api', `geminiEnterpriseWeb/${endpoint}`, { args })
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
          browserStart: (startRequest) => this.browserRpc('browserStart', { startRequest }),
          browserFrame: (frameRequest) => this.browserRpc('browserFrame', { frameRequest }),
          browserInput: (inputRequest) => this.browserRpc('browserInput', { inputRequest }),
          browserStop: () => this.browserRpc('browserStop', {}),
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

    function eventModifiers(e) {
      return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0)
    }

    /** Interactive embedded browser rendered directly inside Settings → Gemini Enterprise Web. */
    function EmbeddedBrowser(props) {
      const { t } = props
      const s = props.useGeminiEnterpriseWebCard((snapshot) => snapshot)
      const [urlInput, setUrlInput] = React.useState(s.portalUrl.text || '')
      const [running, setRunning] = React.useState(false)
      const [starting, setStarting] = React.useState(false)
      const [frame, setFrame] = React.useState('')
      const [vpSize, setVpSize] = React.useState({ width: 1080, height: 680 })
      const [authInfo, setAuthInfo] = React.useState(null)
      const [errMsg, setErrMsg] = React.useState('')
      const seqRef = React.useRef(0)
      const lastMoveRef = React.useRef(0)
      const savedPortalRef = React.useRef(s.portalUrl.text || '')
      const vpRef = React.useRef(null)
      const autoStartedRef = React.useRef(false)
      const urlFocusedRef = React.useRef(false)
      const browserStopRef = React.useRef(props.browserStop)
      browserStopRef.current = props.browserStop
      const browserFrameRef = React.useRef(props.browserFrame)
      browserFrameRef.current = props.browserFrame
      const applyStateRef = React.useRef(null)

      React.useEffect(() => {
        if (s.portalUrl.text && !urlInput) setUrlInput(s.portalUrl.text)
        if (s.portalUrl.text) savedPortalRef.current = s.portalUrl.text
      }, [s.portalUrl.text])

      const applyState = React.useCallback(
        (st) => {
          if (!st) return
          if (st.ok === false) {
            setErrMsg(st.code === 'RPC_UNAVAILABLE' ? t('browserRpcUnavailable') : st.message || t('browserError'))
            setRunning(false)
            return
          }
          setErrMsg('')
          setRunning(Boolean(st.running))
          if (st.width && st.height) setVpSize({ width: st.width, height: st.height })
          if (st.frame) setFrame(st.frame)
          if (typeof st.frameSeq === 'number') seqRef.current = st.frameSeq
          if (st.url && st.url !== 'about:blank' && !urlFocusedRef.current) setUrlInput(st.url)
          if (st.auth?.captured) {
            setAuthInfo(st.auth)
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
          setStarting(true)
          setErrMsg('')
          try {
            const st = await props.browserStart?.({ url: u })
            applyState(st)
            setTimeout(() => {
              vpRef.current?.focus?.()
            }, 50)
          } catch (err) {
            setErrMsg(`${t('browserError')} ${err?.message || err}`)
          } finally {
            setStarting(false)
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
        if (!running) return
        let active = true
        let inFlight = false
        const tick = async () => {
          if (!active || inFlight) return
          inFlight = true
          try {
            const st = await browserFrameRef.current?.({ sinceSeq: seqRef.current })
            if (active) applyStateRef.current?.(st)
          } catch {
          } finally {
            inFlight = false
          }
        }
        const id = setInterval(tick, 180)
        return () => {
          active = false
          clearInterval(id)
        }
      }, [running])

      React.useEffect(
        () => () => {
          browserStopRef.current?.().catch(() => {})
        },
        []
      )

      const coordsOf = (e) => {
        const rect = vpRef.current?.getBoundingClientRect()
        if (!rect || !rect.width || !rect.height) return { x: 0, y: 0 }
        return {
          x: Math.round(((e.clientX - rect.left) / rect.width) * vpSize.width),
          y: Math.round(((e.clientY - rect.top) / rect.height) * vpSize.height),
        }
      }

      const sendInput = (payload) => {
        if (!running) return
        props.browserInput?.({ ...payload, sinceSeq: seqRef.current }).then(applyState, () => {})
      }

      const handleKeyDown = (e) => {
        if (!running) return
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'v') return // allow native onPaste
        e.preventDefault()
        e.stopPropagation()
        const isChar = e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey
        const text = isChar ? e.key : e.key === 'Enter' ? '\r' : ''
        sendInput({
          type: 'keyDown',
          key: e.key,
          code: e.code,
          keyCode: e.keyCode || 0,
          modifiers: eventModifiers(e),
          text,
        })
      }

      const handleKeyUp = (e) => {
        if (!running) return
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'v') return // allow native onPaste
        e.preventDefault()
        e.stopPropagation()
        sendInput({
          type: 'keyUp',
          key: e.key,
          code: e.code,
          keyCode: e.keyCode || 0,
          modifiers: eventModifiers(e),
        })
      }

      const handleCompositionEnd = (e) => {
        if (!running) return
        if (e.data) sendInput({ type: 'insertText', text: e.data })
      }

      const handlePaste = (e) => {
        if (!running) return
        const text = e.clipboardData?.getData('text')
        if (text) {
          e.preventDefault()
          sendInput({ type: 'insertText', text })
        }
      }

      return jsxs('div', {
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          border: '1px solid var(--dsw-alias-border-l2)',
          borderRadius: 10,
          overflow: 'hidden',
          background: 'var(--dsw-alias-bg-layer-1)',
        },
        children: [
          jsxs('form', {
            onSubmit: (e) => {
              e.preventDefault()
              if (running) sendInput({ type: 'navigate', url: urlInput })
              else launch(urlInput)
            },
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '8px 10px',
              borderBottom: '1px solid var(--dsw-alias-border-l2)',
            },
            children: [
              jsx('button', {
                type: 'button',
                style: { ...BUTTON, padding: '4px 8px' },
                disabled: !running,
                title: 'Back',
                onClick: () => {
                  sendInput({ type: 'back' })
                },
                children: '←',
              }),
              jsx('button', {
                type: 'button',
                style: { ...BUTTON, padding: '4px 8px' },
                disabled: !running,
                title: 'Reload',
                onClick: () => {
                  sendInput({ type: 'reload' })
                },
                children: '↻',
              }),
              jsx('input', {
                type: 'text',
                value: urlInput,
                placeholder: t('browserUrlPlaceholder'),
                spellCheck: false,
                autoComplete: 'off',
                style: {
                  flex: 1,
                  minWidth: 0,
                  fontFamily: 'monospace',
                  fontSize: 12,
                  padding: '5px 8px',
                  borderRadius: 6,
                  border: '1px solid var(--dsw-alias-border-l2)',
                  background: 'transparent',
                  color: 'var(--dsw-alias-label-primary)',
                },
                onFocus: () => {
                  urlFocusedRef.current = true
                },
                onBlur: () => {
                  urlFocusedRef.current = false
                },
                onChange: (e) => {
                  setUrlInput(e.target.value)
                },
              }),
              jsx('button', {
                type: 'submit',
                style: BUTTON,
                disabled: starting || !urlInput.trim(),
                children: starting ? t('browserStarting') : t('browserGo'),
              }),
              running &&
                jsx('button', {
                  type: 'button',
                  style: BUTTON,
                  onClick: () => {
                    props
                      .browserStop?.()
                      .then(() => {
                        setRunning(false)
                        setFrame('')
                      })
                      .catch(() => {})
                  },
                  children: t('browserClose'),
                }),
            ],
          }),
          authInfo?.captured &&
            jsx('div', {
              style: {
                padding: '6px 12px',
                fontSize: 12,
                color: 'var(--dsw-alias-status-success, #3fb950)',
                borderBottom: '1px solid var(--dsw-alias-border-l2)',
              },
              children: `${t('browserCaptured')} (${authInfo.cookieCount} cookies${authInfo.hasApiKey ? ', API key' : ''}).${authInfo.hasApiKey ? '' : ` ${t('browserNoKeyNote')}`}`,
            }),
          errMsg &&
            jsx('div', {
              style: {
                padding: '6px 12px',
                fontSize: 12,
                color: 'var(--dsw-alias-status-danger, #f85149)',
                borderBottom: '1px solid var(--dsw-alias-border-l2)',
              },
              children: errMsg,
            }),
          jsx('div', {
            ref: vpRef,
            tabIndex: 0,
            onMouseDown: (e) => {
              if (!running) return
              vpRef.current?.focus?.()
              e.preventDefault()
              const { x, y } = coordsOf(e)
              sendInput({
                type: 'mouseDown',
                x,
                y,
                button: e.button,
                clickCount: e.detail || 1,
                modifiers: eventModifiers(e),
              })
            },
            onMouseUp: (e) => {
              if (!running) return
              e.preventDefault()
              const { x, y } = coordsOf(e)
              sendInput({
                type: 'mouseUp',
                x,
                y,
                button: e.button,
                clickCount: e.detail || 1,
                modifiers: eventModifiers(e),
              })
            },
            onMouseMove: (e) => {
              if (!running) return
              const now = Date.now()
              if (now - lastMoveRef.current < 50) return
              lastMoveRef.current = now
              const { x, y } = coordsOf(e)
              sendInput({ type: 'mouseMove', x, y, modifiers: eventModifiers(e) })
            },
            onWheel: (e) => {
              if (!running) return
              e.preventDefault()
              const { x, y } = coordsOf(e)
              sendInput({ type: 'wheel', x, y, deltaX: e.deltaX, deltaY: e.deltaY, modifiers: eventModifiers(e) })
            },
            onContextMenu: (e) => {
              if (running) e.preventDefault()
            },
            onKeyDown: handleKeyDown,
            onKeyUp: handleKeyUp,
            onCompositionEnd: handleCompositionEnd,
            onPaste: handlePaste,
            style: {
              position: 'relative',
              width: '100%',
              aspectRatio: `${vpSize.width} / ${vpSize.height}`,
              background: '#0d1117',
              outline: 'none',
              cursor: running ? 'default' : 'auto',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              overflow: 'hidden',
            },
            children: frame
              ? jsx('img', {
                  src: frame,
                  alt: 'Embedded browser',
                  draggable: false,
                  style: { width: '100%', height: '100%', objectFit: 'contain', display: 'block', userSelect: 'none' },
                })
              : jsx('div', {
                  style: {
                    padding: 24,
                    textAlign: 'center',
                    fontSize: 13,
                    color: 'var(--dsw-alias-label-tertiary)',
                    maxWidth: 460,
                  },
                  children: starting ? t('browserStarting') : t('browserEmpty'),
                }),
          }),
        ],
      })
    }

    /** Settings → Gemini Enterprise Web: embedded browser first, cURL (bash) & manual settings in a dropdown below. */
    function GeminiEnterpriseSection(props) {
      const { t } = props
      const s = props.useGeminiEnterpriseWebCard((snapshot) => snapshot)
      const connected = Boolean(s.apiKeyState?.configured && s.cookieState?.configured && s.portalUrl?.text)
      return jsxs('div', {
        style: {
          maxWidth: 960,
          color: 'var(--dsw-alias-label-primary)',
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
        },
        children: [
          jsxs('div', {
            style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
            children: [
              jsxs('div', {
                children: [
                  jsx('h2', { style: { margin: 0, fontSize: 18, fontWeight: 600 }, children: t('title') }),
                  jsx('p', {
                    style: { margin: '2px 0 0', fontSize: 13, color: 'var(--dsw-alias-label-tertiary)' },
                    children: t('description'),
                  }),
                ],
              }),
              jsx('span', {
                style: {
                  fontSize: 12,
                  fontWeight: 500,
                  padding: '3px 10px',
                  borderRadius: 999,
                  border: '1px solid var(--dsw-alias-border-l2)',
                  color: connected ? 'var(--dsw-alias-status-success, #3fb950)' : 'var(--dsw-alias-label-tertiary)',
                },
                children: connected ? t('browserStatusConnected') : t('browserStatusUnset'),
              }),
            ],
          }),
          jsx(EmbeddedBrowser, props),
          jsxs('div', {
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
              padding: '10px 12px',
              border: '1px solid var(--dsw-alias-border-l2)',
              borderRadius: 8,
            },
            children: [
              jsxs('label', {
                htmlFor: 'plugin-config-gemini-enterprise-web-web-search',
                style: {
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 8,
                  fontSize: 13,
                  fontWeight: 600,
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
                      Promise.resolve(props.save()).catch(() => {})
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
          jsxs('details', {
            style: {
              border: '1px solid var(--dsw-alias-border-l2)',
              borderRadius: 8,
              padding: '8px 12px',
            },
            children: [
              jsx('summary', {
                style: { cursor: 'pointer', fontSize: 13, fontWeight: 600, userSelect: 'none' },
                children: t('backupSummary'),
              }),
              jsxs('div', {
                style: { display: 'flex', flexDirection: 'column', gap: 14, paddingTop: 12 },
                children: [jsx(ImportBox, props), jsx(GeminiEnterpriseCard, props)],
              }),
            ],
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
        'gemini-enterprise-web: grounding reasoning body'
      )
      ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh, en }), 'gemini-enterprise-web: dictionaries')
      const card = new GeminiEnterpriseCardController(ctx.configForms.get(SETTINGS_NS), ctx)
      ctx.effect(
        () => () => {
          card.dispose()
        },
        'gemini-enterprise-web: form subscription'
      )
      ctx.effect(
        () =>
          ctx.remote.$on('credentials/reference-updated', () => {
            card.readCredentials()
          }),
        'gemini-enterprise-web: credential invalidations'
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
        'gemini-enterprise-web: settings section'
      )

      // /geweb slash command: opens Settings directly to the Gemini Enterprise Web section.
      const openSettingsSection = () => {
        const entry = ctx.slots.entries('sidebar.settings')?.[0]
        const storeHandle = entry?.store ?? entry?.options?.store
        const actions = storeHandle?.create?.()?.actions
        if (typeof actions?.openSection === 'function') {
          actions.openSection(SETTINGS_NS)
          return
        }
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
              ui: {
                kind: 'action',
                run: () => {
                  openSettingsSection()
                },
              },
            }),
          'gemini-enterprise-web: /geweb command'
        )
      })
    }

    module.exports = { apply, inject, NS: LOCALE_NS, parseImport }
    return module.exports
  },
})
