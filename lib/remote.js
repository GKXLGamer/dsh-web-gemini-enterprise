// Typert Remote service exposing browser-auth endpoints to lib/client.js without leaking secrets.
// Dynamically imports @deepseek-ai/dsh-typert-protocol so standalone unit tests need no host runtime.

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
 * Register `geminiEnterprise/browserStatus` and `geminiEnterprise/browserSync` on the DSH Typert gateway.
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

    browserStatus(statusRequest) {
      return this.handlers.status(statusRequest ?? {})
    }

    browserSync(syncRequest) {
      return this.handlers.sync(syncRequest ?? {})
    }
  }

  markRemote(Remote, GeminiEnterpriseRemote.prototype, 'browserStatus', 'browserStatus')
  markRemote(Remote, GeminiEnterpriseRemote.prototype, 'browserSync', 'browserSync')

  try {
    return new GeminiEnterpriseRemote(ctx, surface)
  } catch (err) {
    console.warn(`gemini-enterprise: remote service not installed: ${err?.message ?? err}`)
    return null
  }
}
