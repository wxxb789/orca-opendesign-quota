import type { Disposable, JsonValue, OrcaWorkerApi } from 'orca/worker'
import { fetchQuotaSnapshot } from './opendesign'
import {
  DEFAULT_API_BASE_URL,
  DEFAULT_CONFIG_PATH,
  DEFAULT_POLL_INTERVAL_SECONDS,
  QuotaError,
  STATUS_BAR_ITEM_ID,
  STORAGE_SNAPSHOT_KEY,
  formatStatusBarText,
  formatStatusBarTooltip,
  formatUtcTime,
  isQuotaSnapshot,
  normalizePollIntervalSeconds,
  toStatusBarTone,
  type QuotaErrorInfo,
  type QuotaState
} from './quota'

export interface PollTimer {
  set(callback: () => void, ms: number): unknown
  clear(handle: unknown): void
}

export interface Poller {
  schedule(): void
  reschedule(): void
  cancel(): void
}

const defaultPollTimer: PollTimer = {
  set(callback, ms) {
    const handle = setTimeout(callback, ms)
    const timer = handle as unknown as { unref?: () => void }
    if (typeof timer.unref === 'function') timer.unref()
    return handle
  },
  clear(handle) {
    clearTimeout(handle as unknown as number)
  }
}

export function createPoller(
  intervalMs: () => number,
  onTick: () => unknown,
  timer: PollTimer = defaultPollTimer
): Poller {
  let handle: unknown = null
  let stopped = false
  const clearPending = (): void => {
    if (handle !== null) {
      timer.clear(handle)
      handle = null
    }
  }
  const schedule = (): void => {
    if (stopped || handle !== null) return
    handle = timer.set(() => {
      handle = null
      if (stopped) return
      let tick: Promise<unknown>
      try {
        tick = Promise.resolve(onTick())
      } catch {
        tick = Promise.resolve()
      }
      void tick
        .catch(() => {})
        .finally(() => {
          if (!stopped) schedule()
        })
    }, Math.max(1, intervalMs()))
  }
  return {
    schedule,
    reschedule() {
      if (stopped) return
      clearPending()
      schedule()
    },
    cancel() {
      stopped = true
      clearPending()
    }
  }
}

export function toErrorInfo(error: unknown): QuotaErrorInfo {
  if (error instanceof QuotaError) {
    const info: QuotaErrorInfo = { code: error.code, message: error.message }
    if (error.status !== undefined) info.status = error.status
    if (error.retryAfterMs !== undefined) info.retryAfterMs = error.retryAfterMs
    return info
  }
  return { code: 'unexpected_error', message: 'Unexpected error while refreshing OpenDesign quota.' }
}

function errorCode(error: unknown): string {
  if (error instanceof QuotaError) return error.code
  if (error instanceof Error) {
    if ('code' in error && typeof error.code === 'string' && error.code.length > 0) return error.code
    if (error.name.length > 0) return error.name
  }
  return 'error'
}

function statusBarParams(state: QuotaState) {
  if (state.error) {
    const lastUpdated = state.snapshot ? ` Last updated ${formatUtcTime(state.updatedAt)}.` : ''
    return {
      id: STATUS_BAR_ITEM_ID,
      text: state.snapshot ? `${formatStatusBarText(state.snapshot)} !` : 'OpenDesign error',
      tone: 'danger' as const,
      tooltip: `OpenDesign quota error: ${state.error.message}${lastUpdated}`,
      visible: true
    }
  }
  if (state.snapshot) {
    return {
      id: STATUS_BAR_ITEM_ID,
      text: formatStatusBarText(state.snapshot),
      tone: toStatusBarTone(state.snapshot.tone),
      tooltip: formatStatusBarTooltip(state.snapshot),
      visible: true
    }
  }
  return {
    id: STATUS_BAR_ITEM_ID,
    text: 'OpenDesign …',
    tone: 'neutral' as const,
    tooltip: state.refreshing ? 'Refreshing OpenDesign quota…' : 'OpenDesign quota not loaded yet.',
    visible: true
  }
}

export function startWorker(orca: OrcaWorkerApi): () => void {
  let state: QuotaState = {
    snapshot: null,
    error: null,
    updatedAt: null,
    lastAttemptAt: null,
    refreshing: false
  }
  let inflight: Promise<QuotaState> | null = null
  let disposed = false
  let pollIntervalMs = DEFAULT_POLL_INTERVAL_SECONDS * 1000
  const disposables: Disposable[] = []
  let settingsDisposable: Disposable | null = null

  const poller = createPoller(
    () => pollIntervalMs,
    () => refresh({ broadcast: true })
  )

  async function readSettings(): Promise<{ configPath: string; apiBaseUrl: string; pollIntervalSeconds: number }> {
    const [pollValue, configValue, apiValue] = await Promise.all([
      orca.settings.get('pollIntervalSeconds').catch(() => undefined),
      orca.settings.get('configPath').catch(() => undefined),
      orca.settings.get('apiBaseUrl').catch(() => undefined)
    ])
    const configPath = typeof configValue === 'string' && configValue.trim().length > 0 ? configValue.trim() : DEFAULT_CONFIG_PATH
    const apiBaseUrl = typeof apiValue === 'string' && apiValue.trim().length > 0 ? apiValue.trim() : DEFAULT_API_BASE_URL
    return {
      configPath,
      apiBaseUrl,
      pollIntervalSeconds: normalizePollIntervalSeconds(pollValue)
    }
  }

  async function updateStatusBar(): Promise<void> {
    try {
      await orca.host.call('statusBar.update', statusBarParams(state))
    } catch (error) {
      orca.log(`OpenDesign quota status bar update failed (${errorCode(error)}).`)
    }
  }

  function getState(): QuotaState {
    return { ...state }
  }

  function refresh(options: { broadcast: boolean }): Promise<QuotaState> {
    if (disposed) return Promise.resolve(getState())
    if (inflight) {
      return inflight.then((current) => {
        if (options.broadcast && !disposed) orca.panels.post('quota.changed', current)
        return current
      })
    }
    const attemptAt = Date.now()
    state = { ...state, refreshing: true, lastAttemptAt: attemptAt }
    const task = (async (): Promise<QuotaState> => {
      const settings = await readSettings()
      const nextPollMs = settings.pollIntervalSeconds * 1000
      if (nextPollMs !== pollIntervalMs) {
        pollIntervalMs = nextPollMs
        poller.reschedule()
      }
      const now = Date.now()
      try {
        const snapshot = await fetchQuotaSnapshot({
          configPath: settings.configPath,
          apiBaseUrl: settings.apiBaseUrl,
          now: () => now
        })
        state = {
          snapshot,
          error: null,
          updatedAt: snapshot.fetchedAt,
          lastAttemptAt: attemptAt,
          refreshing: false
        }
        try {
          await orca.storage.set(STORAGE_SNAPSHOT_KEY, snapshot as unknown as JsonValue)
        } catch (error) {
          orca.log(`OpenDesign quota cache write failed (${errorCode(error)}).`)
        }
      } catch (error) {
        const info = toErrorInfo(error)
        state = { ...state, error: info, lastAttemptAt: attemptAt, refreshing: false }
        orca.log(`OpenDesign quota refresh failed: ${info.code}: ${info.message}`)
      }
      if (!disposed) {
        await updateStatusBar()
        if (options.broadcast) orca.panels.post('quota.changed', getState())
      }
      return getState()
    })()
    inflight = task.finally(() => {
      inflight = null
    })
    return inflight
  }

  async function bootstrap(): Promise<void> {
    try {
      const settings = await readSettings()
      pollIntervalMs = settings.pollIntervalSeconds * 1000
      const cached = await orca.storage.get(STORAGE_SNAPSHOT_KEY).catch(() => null)
      if (!disposed && isQuotaSnapshot(cached)) {
        state = { ...state, snapshot: cached, updatedAt: cached.fetchedAt }
        await updateStatusBar()
      }
    } catch (error) {
      orca.log(`OpenDesign quota startup failed (${errorCode(error)}).`)
    }
    if (disposed) return
    poller.schedule()
    void refresh({ broadcast: false })
  }

  const ready = bootstrap()

  disposables.push(
    orca.panels.handle('quota.get', async () => {
      await ready
      return getState()
    })
  )
  disposables.push(
    orca.panels.handle('quota.refresh', async () => {
      await ready
      return refresh({ broadcast: true })
    })
  )
  disposables.push(
    orca.commands.register('refresh', async () => {
      await ready
      const next = await refresh({ broadcast: true })
      if (next.error) return `OpenDesign Quota: ${next.error.message}`
      return 'OpenDesign Quota refreshed.'
    })
  )
  disposables.push(
    orca.commands.register('openPanel', async () => {
      await ready
      const next = await refresh({ broadcast: true })
      if (next.error) return `OpenDesign Quota: ${next.error.message}`
      return 'OpenDesign Quota refreshed. Open the OpenDesign Quota panel from the right sidebar.'
    })
  )

  settingsDisposable = orca.settings.onDidChange(({ key }) => {
    if (disposed) return
    if (key === 'pollIntervalSeconds') {
      void readSettings()
        .then((settings) => {
          if (disposed) return
          pollIntervalMs = settings.pollIntervalSeconds * 1000
          poller.reschedule()
        })
        .catch(() => {})
    } else if (key === 'configPath' || key === 'apiBaseUrl') {
      void refresh({ broadcast: true })
    }
  })

  return () => {
    disposed = true
    poller.cancel()
    settingsDisposable?.dispose()
    settingsDisposable = null
    for (const disposable of disposables) disposable.dispose()
    disposables.length = 0
  }
}

let cleanup: (() => void) | null = null

export default function activate(orca: OrcaWorkerApi): void {
  cleanup?.()
  cleanup = startWorker(orca)
}

export function deactivate(): void {
  cleanup?.()
  cleanup = null
}
