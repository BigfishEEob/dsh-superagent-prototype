/** Open a DSH Session in the workspace after ensuring the session catalog is loaded. */
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/**
 * Thrown by `openKnownSession` when the host Session catalog is not ready or does not list the target Session.
 * The management panel catches it to display a localized error message.
 */
export class SessionNavigationError extends Error {
  constructor(readonly code: 'not-ready' | 'not-listed') { super(code) }
}

/** Select `id` in the workspace once the catalog lists it, unless aborted first. */
export async function openKnownSession(sessions: Pick<ISessions, 'list' | 'refresh'>, id: SessionId, open: (id: SessionId) => void, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false
  if (sessions.list.getSnapshot().phase !== 'ready' || !sessions.list.getSnapshot().byId[id]) await sessions.refresh()
  if (signal.aborted) return false
  const list = sessions.list.getSnapshot()
  if (list.phase !== 'ready') throw new SessionNavigationError('not-ready')
  if (!list.byId[id]) throw new SessionNavigationError('not-listed')
  open(id)
  return true
}

export interface MasterSessionLinkBrowser {
  location: Pick<Location, 'hash' | 'pathname' | 'search'>
  history: Pick<History, 'state' | 'replaceState'>
  addEventListener(type: 'hashchange', listener: () => void): void
  removeEventListener(type: 'hashchange', listener: () => void): void
}

const MASTER_SESSION_LINK = '#open=master'

/** Consume the deployment-panel deep link outside the main panel, which may be unmounted while a worker Session is selected. */
export function watchMasterSessionLink({ browser, sessions, readMasterId, openSession, retryMs = 500,
  fetchTimeoutMs = 2_000, sessionTimeoutMs = 5_000, maxWaitMs = 30_000 }: {
  browser: MasterSessionLinkBrowser
  sessions: Pick<ISessions, 'list' | 'refresh'>
  readMasterId: (signal: AbortSignal) => Promise<SessionId | undefined>
  openSession: (id: SessionId) => void
  retryMs?: number
  fetchTimeoutMs?: number
  sessionTimeoutMs?: number
  maxWaitMs?: number
}): () => void {
  let controller: AbortController | undefined
  const clearLink = () => {
    if (browser.location.hash !== MASTER_SESSION_LINK) return
    try {
      browser.history.replaceState(browser.history.state, '', `${browser.location.pathname}${browser.location.search}`)
    } catch {
      /* The main Session is open; an uncleaned fragment must not undo navigation. */
    }
  }
  const openFromHash = () => {
    controller?.abort()
    controller = undefined
    if (browser.location.hash !== MASTER_SESSION_LINK) return
    const request = new AbortController()
    controller = request
    const deadline = Date.now() + maxWaitMs
    void (async () => {
      try {
        while (!request.signal.aborted && browser.location.hash === MASTER_SESSION_LINK) {
          const remaining = deadline - Date.now()
          if (remaining <= 0) break
          const masterResult = await withTimeout(request.signal, Math.min(fetchTimeoutMs, remaining), undefined, readMasterId)
          if (request.signal.aborted || browser.location.hash !== MASTER_SESSION_LINK) return
          if (masterResult.value) {
            const openRemaining = deadline - Date.now()
            if (openRemaining <= 0) break
            const navigation = await withTimeout(request.signal, Math.min(sessionTimeoutMs, openRemaining), false,
              signal => openKnownSession(sessions, masterResult.value!, openSession, signal))
            if (request.signal.aborted || browser.location.hash !== MASTER_SESSION_LINK) return
            if (navigation.timedOut) { clearLink(); return }
            if (navigation.value) { clearLink(); return }
          }
          const waitMs = deadline - Date.now()
          if (waitMs <= 0) break
          await pause(request.signal, Math.min(retryMs, waitMs))
        }
        if (!request.signal.aborted) clearLink()
      } finally {
        if (controller === request) {
          request.abort()
          controller = undefined
        }
      }
    })()
  }
  browser.addEventListener('hashchange', openFromHash)
  openFromHash()
  return () => {
    browser.removeEventListener('hashchange', openFromHash)
    controller?.abort()
    controller = undefined
  }
}

function withTimeout<T>(parent: AbortSignal, ms: number, fallback: T, run: (signal: AbortSignal) => Promise<T>): Promise<{ value: T; timedOut: boolean }> {
  if (parent.aborted) return Promise.resolve({ value: fallback, timedOut: false })
  const request = new AbortController()
  let timedOut = false
  let resolveTimeout!: (value: T) => void
  const timeout = new Promise<T>(resolve => { resolveTimeout = resolve })
  const abort = (timeoutElapsed = false) => {
    timedOut = timeoutElapsed
    request.abort()
    resolveTimeout(fallback)
  }
  const abortWithParent = () => abort()
  parent.addEventListener('abort', abortWithParent, { once: true })
  const timer = setTimeout(() => abort(true), ms)
  const work = Promise.resolve().then(() => run(request.signal)).catch(() => fallback)
  return Promise.race([work, timeout]).then(value => ({ value, timedOut })).finally(() => {
    clearTimeout(timer)
    parent.removeEventListener('abort', abortWithParent)
    request.abort()
  })
}

function pause(signal: AbortSignal, ms: number): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return }
    let timer: ReturnType<typeof setTimeout>
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    timer = setTimeout(finish, ms)
    signal.addEventListener('abort', finish, { once: true })
  })
}
