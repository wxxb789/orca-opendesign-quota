import type { Disposable, JsonValue, OrcaWorkerApi } from 'orca/worker'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fetchQuotaSnapshot } from './opendesign'
import {
  DEFAULT_API_BASE_URL,
  DEFAULT_CONFIG_PATH,
  DEFAULT_POLL_INTERVAL_SECONDS,
  MANUAL_REFRESH_COOLDOWN_MS,
  MAX_POLL_INTERVAL_SECONDS,
  MAX_STATUS_BAR_TEXT_LENGTH,
  QuotaError,
  STATUS_BAR_ITEM_ID,
  STORAGE_SNAPSHOT_KEY,
  clampRetryAfterMs,
  formatStatusBarText,
  formatStatusBarTooltip,
  formatUtcTime,
  isQuotaSnapshot,
  normalizeDisplayText,
  normalizePollIntervalSeconds,
  toStatusBarTone,
  truncateTooltip,
  type QuotaErrorInfo,
  type QuotaState
} from './quota'

export const DEFAULT_PLUGIN_KEYS = ['wxxb789.opendesign-quota', 'local.opendesign-quota'] as const
export const PANEL_ID = 'opendesign-quota'

export type PanelOpener = () => Promise<boolean>

export interface ResolveOrcaCliOptions {
  platform?: string
  execPath?: string
  fileExists?: (path: string) => boolean
}

export function resolveOrcaCliPath(options: ResolveOrcaCliOptions = {}): string {
  const platform = options.platform ?? process.platform
  const execPath = options.execPath ?? process.execPath
  const fileExists = options.fileExists ?? existsSync
  if (execPath) {
    const execDir = dirname(execPath)
    const candidates =
      platform === 'win32'
        ? [join(execDir, 'resources', 'bin', 'orca.exe')]
        : [
            join(execDir, 'resources', 'bin', 'orca'),
            join(execDir, '..', 'Resources', 'bin', 'orca')
          ]
    for (const candidate of candidates) {
      if (fileExists(candidate)) return candidate
    }
  }
  return platform === 'win32' ? 'orca.exe' : 'orca'
}

export function childEnvWithoutRunAsNode(env: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  const next: Record<string, string | undefined> = { ...env }
  delete next.ELECTRON_RUN_AS_NODE
  return next
}

function openPanelByKey(pluginKey: string, cliPath: string): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>()
  try {
    const child = spawn(cliPath, ['plugin', 'open', pluginKey, '--panel', PANEL_ID], {
      stdio: 'ignore',
      windowsHide: true,
      env: childEnvWithoutRunAsNode()
    })
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      resolve(ok)
    }
    const timeout = setTimeout(() => {
      try {
        child.kill()
      } catch {}
      finish(false)
    }, 4000)
    const timer = timeout as unknown as { unref?: () => void }
    if (typeof timer.unref === 'function') timer.unref()
    child.once('error', () => finish(false))
    child.once('close', (code) => finish(code === 0))
  } catch {
    resolve(false)
  }
  return promise
}

const defaultPanelOpener: PanelOpener = async () => {
  const cliPath = resolveOrcaCliPath()
  for (const pluginKey of DEFAULT_PLUGIN_KEYS) {
    if (await openPanelByKey(pluginKey, cliPath)) return true
  }
  return false
}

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

export function formatHostErrorDetail(error: unknown): string {
  const code = errorCode(error)
  if (!(error instanceof Error)) return code
  const detail = normalizeDisplayText(error.message, 200)
  if (detail.length === 0 || detail === code) return code
  return `${code}: ${detail}`
}

function statusBarParams(state: QuotaState) {
  if (state.error) {
    const lastUpdated = state.snapshot ? ` Last updated ${formatUtcTime(state.updatedAt)}.` : ''
    return {
      id: STATUS_BAR_ITEM_ID,
      text: normalizeDisplayText(state.snapshot ? `${formatStatusBarText(state.snapshot)}!` : 'OD !', MAX_STATUS_BAR_TEXT_LENGTH),
      tone: 'danger' as const,
      tooltip: truncateTooltip(`OpenDesign quota error: ${state.error.message}${lastUpdated}`),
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
    text: 'OD --',
    tone: 'neutral' as const,
    tooltip: state.refreshing ? 'Refreshing OpenDesign quota…' : 'OpenDesign quota not loaded yet.',
    visible: true
  }
}

function configuredApiBaseUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  if (trimmed.replace(/\/+$/, '').toLowerCase() === DEFAULT_API_BASE_URL.toLowerCase()) return null
  return trimmed
}

interface ActiveRefresh {
  controller: AbortController
  promise: Promise<QuotaState>
}

export function startWorker(
  orca: OrcaWorkerApi,
  timer: PollTimer = defaultPollTimer,
  openPanel: PanelOpener = defaultPanelOpener,
  now: () => number = Date.now
): () => void {
  let state: QuotaState = {
    snapshot: null,
    error: null,
    updatedAt: null,
    lastAttemptAt: null,
    refreshing: false
  }
  let active: ActiveRefresh | null = null
  let disposed = false
  let pollIntervalMs = DEFAULT_POLL_INTERVAL_SECONDS * 1000
  let settingsRevision = 0
  let rerunNeeded = false
  let nextPollDelayMs: number | null = null
  let consecutiveErrors = 0
  let backoffActive = false
  const disposables: Disposable[] = []
  let settingsDisposable: Disposable | null = null

  const poller = createPoller(
    () => {
      if (nextPollDelayMs !== null) {
        const delay = nextPollDelayMs
        nextPollDelayMs = null
        return delay
      }
      return pollIntervalMs
    },
    () => refresh({ broadcast: true }),
    timer
  )

  function applyPollDelayForOutcome(error: QuotaErrorInfo | null): void {
    if (error !== null) {
      consecutiveErrors += 1
      const maxPollMs = MAX_POLL_INTERVAL_SECONDS * 1000
      const expBackoffMs = Math.min(maxPollMs, pollIntervalMs * Math.pow(2, Math.min(consecutiveErrors, 10)))
      const retryAfterMs = error.code === 'rate_limited' ? clampRetryAfterMs(error.retryAfterMs) : null
      nextPollDelayMs = retryAfterMs !== null ? Math.max(expBackoffMs, retryAfterMs) : expBackoffMs
      backoffActive = true
      poller.reschedule()
    } else {
      consecutiveErrors = 0
      if (backoffActive) {
        backoffActive = false
        nextPollDelayMs = null
        poller.reschedule()
      }
    }
  }

  async function readSettings(): Promise<{ configPath: string; apiBaseUrlOverride: string | null; pollIntervalSeconds: number }> {
    const [pollValue, configValue, apiValue] = await Promise.all([
      orca.settings.get('pollIntervalSeconds').catch(() => undefined),
      orca.settings.get('configPath').catch(() => undefined),
      orca.settings.get('apiBaseUrl').catch(() => undefined)
    ])
    const configPath = typeof configValue === 'string' && configValue.trim().length > 0 ? configValue.trim() : DEFAULT_CONFIG_PATH
    return {
      configPath,
      apiBaseUrlOverride: configuredApiBaseUrl(apiValue),
      pollIntervalSeconds: normalizePollIntervalSeconds(pollValue)
    }
  }

  async function updateStatusBar(): Promise<void> {
    try {
      await orca.host.call('statusBar.update', statusBarParams(state))
    } catch (error) {
      orca.log(`OpenDesign quota status bar update failed (${formatHostErrorDetail(error)}).`)
    }
  }

  function getState(): QuotaState {
    return { ...state }
  }

  function beginRefresh(broadcast: boolean): Promise<QuotaState> {
    if (disposed) return Promise.resolve(getState())
    rerunNeeded = false
    const revision = settingsRevision
    const controller = new AbortController()
    const attemptAt = now()
    state = { ...state, refreshing: true, lastAttemptAt: attemptAt }
    const run = (async (): Promise<QuotaState> => {
      let outcomeError: QuotaErrorInfo | null = null
      try {
        const settings = await readSettings()
        if (revision !== settingsRevision || controller.signal.aborted || disposed) return getState()
        const nextPollMs = settings.pollIntervalSeconds * 1000
        if (nextPollMs !== pollIntervalMs) {
          pollIntervalMs = nextPollMs
          poller.reschedule()
        }
        const fetchedNow = now()
        try {
          const snapshot = await fetchQuotaSnapshot({
            configPath: settings.configPath,
            ...(settings.apiBaseUrlOverride !== null ? { apiBaseUrl: settings.apiBaseUrlOverride } : {}),
            signal: controller.signal,
            now: () => fetchedNow
          })
          if (revision !== settingsRevision || controller.signal.aborted || disposed) return getState()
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
          if (revision !== settingsRevision || controller.signal.aborted || disposed) return getState()
        } catch (error) {
          if (revision !== settingsRevision || controller.signal.aborted || disposed) return getState()
          outcomeError = toErrorInfo(error)
          state = { ...state, error: outcomeError, lastAttemptAt: attemptAt, refreshing: false }
          orca.log(`OpenDesign quota refresh failed: ${outcomeError.code}: ${outcomeError.message}`)
          if (revision !== settingsRevision || controller.signal.aborted || disposed) return getState()
        }
        applyPollDelayForOutcome(outcomeError)
        await updateStatusBar()
        if (revision !== settingsRevision || controller.signal.aborted || disposed) return getState()
        if (broadcast) orca.panels.post('quota.changed', getState())
      } catch (error) {
        if (revision === settingsRevision && !controller.signal.aborted && !disposed) {
          outcomeError = toErrorInfo(error)
          state = { ...state, error: outcomeError, lastAttemptAt: attemptAt, refreshing: false }
          orca.log(`OpenDesign quota refresh failed: ${outcomeError.code}: ${outcomeError.message}`)
          applyPollDelayForOutcome(outcomeError)
          await updateStatusBar()
          if (broadcast && !disposed && revision === settingsRevision) orca.panels.post('quota.changed', getState())
        }
      }
      return getState()
    })()
    const promise = run.finally(() => {
      if (active?.controller === controller) {
        active = null
        if (!disposed && rerunNeeded) {
          rerunNeeded = false
          void beginRefresh(true)
        }
      }
    })
    active = { controller, promise }
    return promise
  }

  function refresh(options: { broadcast: boolean; manual?: boolean }): Promise<QuotaState> {
    if (disposed) return Promise.resolve(getState())
    if (active) {
      if (!rerunNeeded) {
        return active.promise.then((current) => {
          if (options.broadcast && !disposed) orca.panels.post('quota.changed', current)
          return current
        })
      }
      return active.promise.then(() => refresh(options))
    }
    if (options.manual && state.lastAttemptAt !== null) {
      const sinceLastAttempt = now() - state.lastAttemptAt
      if (sinceLastAttempt >= 0 && sinceLastAttempt < MANUAL_REFRESH_COOLDOWN_MS) {
        return Promise.resolve(getState())
      }
    }
    return beginRefresh(options.broadcast)
  }

  function invalidateSettings(): void {
    settingsRevision += 1
    rerunNeeded = true
    consecutiveErrors = 0
    backoffActive = false
    nextPollDelayMs = null
    if (active) {
      active.controller.abort()
    } else if (!disposed) {
      void beginRefresh(true)
    }
  }

  async function bootstrap(): Promise<void> {
    const revision = settingsRevision
    let freshCacheRemainingMs: number | null = null
    try {
      const settings = await readSettings()
      pollIntervalMs = settings.pollIntervalSeconds * 1000
      const cached = await orca.storage.get(STORAGE_SNAPSHOT_KEY).catch(() => null)
      if (!disposed && revision === settingsRevision && isQuotaSnapshot(cached)) {
        state = { ...state, snapshot: cached, updatedAt: cached.fetchedAt }
        await updateStatusBar()
        const age = now() - cached.fetchedAt
        if (age >= 0 && age < pollIntervalMs) {
          freshCacheRemainingMs = Math.max(1, pollIntervalMs - age)
        }
      }
    } catch (error) {
      orca.log(`OpenDesign quota startup failed (${errorCode(error)}).`)
    }
    if (disposed) return
    if (freshCacheRemainingMs !== null) {
      nextPollDelayMs = freshCacheRemainingMs
      poller.schedule()
      return
    }
    poller.schedule()
    void refresh({ broadcast: true })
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
      return refresh({ broadcast: true, manual: true })
    })
  )
  disposables.push(
    orca.commands.register('refresh', async () => {
      await ready
      const next = await refresh({ broadcast: true, manual: true })
      if (next.error) return `OpenDesign Quota: ${next.error.message}`
      return 'OpenDesign Quota refreshed.'
    })
  )
  disposables.push(
    orca.commands.register('openPanel', async () => {
      const openedPromise = openPanel().catch(() => false)
      await ready
      const snapshotAge = state.snapshot ? now() - state.snapshot.fetchedAt : Number.POSITIVE_INFINITY
      const needsRefresh = state.snapshot === null || snapshotAge < 0 || snapshotAge >= pollIntervalMs
      if (needsRefresh) {
        const [opened, next] = await Promise.all([openedPromise, refresh({ broadcast: true })])
        if (next.error) return `OpenDesign Quota: ${next.error.message}`
        if (opened) return 'OpenDesign Quota panel opened and refreshed.'
        return 'OpenDesign Quota refreshed. Open the OpenDesign Quota panel from the right sidebar.'
      }
      const opened = await openedPromise
      if (opened) return 'OpenDesign Quota panel opened.'
      return 'Open the OpenDesign Quota panel from the right sidebar.'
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
      invalidateSettings()
    }
  })

  return () => {
    disposed = true
    active?.controller.abort()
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
