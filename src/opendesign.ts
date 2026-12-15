import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import {
  DEFAULT_API_BASE_URL,
  DEFAULT_CONFIG_PATH,
  QuotaError,
  buildSnapshot,
  expandHomePath,
  parseOpenDesignConfig,
  pickWorkspaceId,
  sanitizeText,
  type QuotaSnapshot
} from './quota'

export * from './quota'

export interface FetchResponseLike {
  ok: boolean
  status: number
  headers?: { get(name: string): string | null }
  json(): Promise<unknown>
}

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; signal?: AbortSignal }
) => Promise<FetchResponseLike>

export interface FetchQuotaSnapshotOptions {
  configPath?: string
  apiBaseUrl?: string
  home?: string
  fetchImpl?: FetchLike
  now?: () => number
  timeoutMs?: number
}

const DEFAULT_FETCH_TIMEOUT_MS = 10_000

function defaultFetchImpl(): FetchLike {
  return async (url, init) => fetch(url, init)
}

function parseRetryAfterMs(value: string | null | undefined): number | undefined {
  if (!value) return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  const seconds = Number(trimmed)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  const at = Date.parse(trimmed)
  if (!Number.isFinite(at)) return undefined
  return Math.max(0, at - Date.now())
}

export function normalizeApiBaseUrl(input: string | null | undefined, fallback?: string | null): string {
  let value = (input ?? '').trim()
  if (!value) value = (fallback ?? '').trim()
  if (!value) value = DEFAULT_API_BASE_URL
  value = value.replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(value)) {
    throw new QuotaError('invalid_config', 'OpenDesign API base URL must start with http:// or https://.')
  }
  return value
}

async function readConfigFile(resolvedPath: string): Promise<unknown> {
  let text: string
  try {
    text = await readFile(resolvedPath, 'utf8')
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new QuotaError('missing_config', `OpenDesign config file not found: ${resolvedPath}`)
    }
    throw new QuotaError('config_unreadable', `Could not read OpenDesign config file: ${resolvedPath}`)
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new QuotaError('invalid_config', `OpenDesign config file is not valid JSON: ${resolvedPath}`)
  }
}

async function requestJson(
  url: string,
  controlKey: string,
  fetchImpl: FetchLike,
  timeoutMs: number
): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    let response: FetchResponseLike
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${controlKey}`,
          Accept: 'application/json'
        },
        signal: controller.signal
      })
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new QuotaError('network_timeout', 'Timed out contacting the OpenDesign API.')
      }
      const name = error instanceof Error && error.name ? error.name : 'Error'
      throw new QuotaError('network_error', `Could not reach the OpenDesign API (${name}).`)
    }

    if (!response.ok) {
      const status = response.status
      if (status === 401) {
        throw new QuotaError('unauthorized', 'OpenDesign rejected the controlKey (HTTP 401). Check the OpenDesign config file.', { status })
      }
      if (status === 402) {
        throw new QuotaError('payment_required', 'OpenDesign billing requires attention (HTTP 402).', { status })
      }
      if (status === 403) {
        throw new QuotaError('forbidden', 'OpenDesign denied access to this workspace (HTTP 403).', { status })
      }
      if (status === 404) {
        throw new QuotaError('not_found', 'OpenDesign API resource not found (HTTP 404).', { status })
      }
      if (status === 429) {
        const retryAfterMs = parseRetryAfterMs(response.headers?.get('retry-after'))
        throw new QuotaError('rate_limited', 'OpenDesign API rate limited the request (HTTP 429).', { status, retryAfterMs })
      }
      throw new QuotaError('http_error', `OpenDesign API request failed (HTTP ${status}).`, { status })
    }

    try {
      return await response.json()
    } catch {
      throw new QuotaError('invalid_response', 'OpenDesign API returned invalid JSON.')
    }
  } finally {
    clearTimeout(timer)
  }
}

export async function fetchQuotaSnapshot(options: FetchQuotaSnapshotOptions = {}): Promise<QuotaSnapshot> {
  const home = options.home ?? homedir()
  const resolvedPath = expandHomePath(options.configPath ?? DEFAULT_CONFIG_PATH, home)
  const rawConfig = await readConfigFile(resolvedPath)
  const parsed = parseOpenDesignConfig(rawConfig)
  const controlKey = parsed.controlKey

  try {
    const baseUrl = normalizeApiBaseUrl(options.apiBaseUrl ?? '', parsed.apiUrl)
    const fetchImpl = options.fetchImpl ?? defaultFetchImpl()
    const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
    let workspaceId = parsed.workspaceId
    if (!workspaceId) {
      const workspacesPayload = await requestJson(`${baseUrl}/api/v1/workspaces`, controlKey, fetchImpl, timeoutMs)
      workspaceId = pickWorkspaceId(workspacesPayload)
      if (!workspaceId) throw new QuotaError('missing_workspace', 'No OpenDesign workspace found for this controlKey.')
    }
    const encodedWorkspaceId = encodeURIComponent(workspaceId)
    const [preflight, wallet] = await Promise.all([
      requestJson(`${baseUrl}/api/v1/workspaces/${encodedWorkspaceId}/billing/preflight`, controlKey, fetchImpl, timeoutMs),
      requestJson(`${baseUrl}/api/v1/workspaces/${encodedWorkspaceId}/wallet/balance`, controlKey, fetchImpl, timeoutMs)
    ])
    const now = options.now ? options.now() : Date.now()
    return buildSnapshot(preflight, wallet, { workspaceId, now })
  } catch (error) {
    if (error instanceof QuotaError) {
      throw new QuotaError(error.code, sanitizeText(error.message, controlKey), {
        status: error.status,
        retryAfterMs: error.retryAfterMs
      })
    }
    throw new QuotaError('unexpected_error', 'Unexpected error while reading OpenDesign quota.')
  }
}
