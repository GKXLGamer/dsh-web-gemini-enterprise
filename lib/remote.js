// Typert Remote service exposing embedded live-browser endpoints to lib/client.js.
// Secrets captured by the browser are persisted directly on the host and never returned to the client.

const REMOTE_NAMESPACE = 'geminiEnterpriseWeb'
const ENDPOINTS = ['browserStart', 'browserFrame', 'browserInput', 'browserStop', 'sessionCompact']

/**
 * Register `geminiEnterpriseWeb/browserStart|browserFrame|browserInput|browserStop` on the Typert gateway.
 * Swallows missing-protocol or duplicate-registration errors so plugin load is never broken.
 */
export async function installGeminiEnterpriseRemote(ctx, handlers) {
  let disposed = false
  ctx?.effect?.(() => () => {
    disposed = true
  })
  try {
    const protocol = await import('@deepseek-ai/dsh-typert-protocol').catch(() => null)
    if (disposed) return null
    const { Remote, TypertRemoteService } = protocol ?? {}
    if (typeof Remote !== 'function' || typeof TypertRemoteService !== 'function') return null

    class GeminiEnterpriseRemote extends TypertRemoteService {
      constructor(hostCtx, surface) {
        super(hostCtx, REMOTE_NAMESPACE)
        this.handlers = surface
      }

      // Explicit parameter names are required: Typert Gateway infers wire arg keys via Function.toString().
      async browserStart(startRequest) {
        return await this.handlers.browserStart(startRequest ?? {})
      }

      async browserFrame(frameRequest) {
        return await this.handlers.browserFrame(frameRequest ?? {})
      }

      async browserInput(inputRequest) {
        return await this.handlers.browserInput(inputRequest ?? {})
      }

      async browserStop() {
        return await this.handlers.browserStop()
      }

      async sessionCompact(compactRequest) {
        return await this.handlers.sessionCompact(compactRequest ?? {})
      }
    }

    for (const name of ENDPOINTS) {
      const inits = []
      Remote(name)(GeminiEnterpriseRemote.prototype[name], {
        kind: 'method',
        name,
        static: false,
        private: false,
        addInitializer: (init) => inits.push(init),
        access: { has: (t) => name in t, get: (t) => t[name] },
      })
      const receiver = Object.create(GeminiEnterpriseRemote.prototype)
      for (const init of inits) init.call(receiver)
    }

    return new GeminiEnterpriseRemote(ctx, handlers)
  } catch (err) {
    console.warn(`gemini-enterprise-web: remote service not installed: ${err?.message ?? err}`)
    return null
  }
}
