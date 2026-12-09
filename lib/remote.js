// Typert Remote service exposing embedded live-browser endpoints to lib/client.js.
// Secrets captured by the browser are persisted directly on the host and never returned to the client.

export const REMOTE_NAMESPACE = 'geminiEnterpriseWeb'

function markRemote(Remote, prototype, method, endpoint) {
  const initializers = []
  const context = {
    kind: 'method',
    name: method,
    static: false,
    private: false,
    addInitializer(initializer) {
      initializers.push(initializer)
    },
    access: {
      has: (target) => method in target,
      get: (target) => target[method],
    },
  }
  Remote(endpoint)(prototype[method], context)
  const receiver = Object.create(prototype)
  for (const initialize of initializers) initialize.call(receiver)
}

/**
 * Register `geminiEnterpriseWeb/browserStart|browserFrame|browserInput|browserStop` on the Typert gateway.
 * Swallows missing-protocol or duplicate-registration errors so plugin load is never broken.
 */
export async function installGeminiEnterpriseRemote(ctx, surface) {
  let protocol
  try {
    protocol = await import('@deepseek-ai/dsh-typert-protocol')
  } catch {
    return null
  }
  const { Remote, TypertRemoteService } = protocol ?? {}
  if (typeof Remote !== 'function' || typeof TypertRemoteService !== 'function') return null

  class GeminiEnterpriseRemote extends TypertRemoteService {
    constructor(hostCtx, handlers) {
      super(hostCtx, REMOTE_NAMESPACE)
      this.handlers = handlers
    }

    browserStart(startRequest) {
      return this.handlers.start(startRequest ?? {})
    }

    browserFrame(frameRequest) {
      return this.handlers.frame(frameRequest ?? {})
    }

    browserInput(inputRequest) {
      return this.handlers.input(inputRequest ?? {})
    }

    browserStop() {
      return this.handlers.stop()
    }
  }

  try {
    markRemote(Remote, GeminiEnterpriseRemote.prototype, 'browserStart', 'browserStart')
    markRemote(Remote, GeminiEnterpriseRemote.prototype, 'browserFrame', 'browserFrame')
    markRemote(Remote, GeminiEnterpriseRemote.prototype, 'browserInput', 'browserInput')
    markRemote(Remote, GeminiEnterpriseRemote.prototype, 'browserStop', 'browserStop')
    return new GeminiEnterpriseRemote(ctx, surface)
  } catch (err) {
    console.warn(`gemini-enterprise-web: remote service not installed: ${err?.message ?? err}`)
    return null
  }
}
