export const DEFAULT_API_BASE_URL = 'https://amr-api.open-design.ai'
export const DEFAULT_CONFIG_PATH = '~/.amr/config.json'
export const DEFAULT_POLL_INTERVAL_SECONDS = 60
export const MIN_POLL_INTERVAL_SECONDS = 5
export const MAX_POLL_INTERVAL_SECONDS = 3600
export const MIN_RETRY_AFTER_MS = 1000
export const MAX_RETRY_AFTER_MS = MAX_POLL_INTERVAL_SECONDS * 1000
export const STATUS_BAR_ITEM_ID = 'quota'
export const STORAGE_SNAPSHOT_KEY = 'lastSnapshot'
export const WARNING_THRESHOLD_PERCENT = 20
export const ERROR_THRESHOLD_PERCENT = 5
export const MAX_STATUS_BAR_TEXT_LENGTH = 64
export const MAX_TOOLTIP_LENGTH = 256

export type QuotaTone = 'default' | 'warning' | 'error'
export type HostTone = 'neutral' | 'warning' | 'danger'
export type WindowKey = 'fiveHour' | 'sevenDay'

export interface QuotaWindow {
  key: WindowKey
  durationSeconds: number
  usedCredits: number
  limitCredits: number
  remainingCredits: number
  remainingPercent: number
  usedPercent: number
  resetsAt: number | null
  windowStart: number | null
}

export interface WalletInfo {
  balanceUsd: number
  expiresAt: number | null
  updatedAt: number | null
}

export interface QuotaSnapshot {
  workspaceId: string
  planTier: string | null
  planEligible: boolean | null
  funding: string | null
  modelCovered: boolean | null
  fiveHour: QuotaWindow | null
  sevenDay: QuotaWindow | null
  wallet: WalletInfo
  minRemainingPercent: number | null
  tone: QuotaTone
  fetchedAt: number
  generatedAt: number | null
}

export interface QuotaErrorInfo {
  code: string
  message: string
  status?: number
  retryAfterMs?: number
}

export interface QuotaState {
  snapshot: QuotaSnapshot | null
  error: QuotaErrorInfo | null
  updatedAt: number | null
  lastAttemptAt: number | null
  refreshing: boolean
}

export interface ParsedConfig {
  controlKey: string
  workspaceId: string | null
  apiUrl: string | null
}

export interface ParsedPreflight {
  workspaceId: string | null
  balanceUsd: number | null
  planTier: string | null
  eligible: boolean | null
  funding: string | null
  modelCovered: boolean | null
  generatedAt: number | null
  fiveHour: QuotaWindow | null
  sevenDay: QuotaWindow | null
}

export interface ParsedWallet {
  workspaceId: string | null
  balanceUsd: number | null
  expiresAt: number | null
  updatedAt: number | null
}

export class QuotaError extends Error {
  readonly code: string
  readonly status?: number
  readonly retryAfterMs?: number

  constructor(code: string, message: string, details?: { status?: number; retryAfterMs?: number }) {
    super(message)
    this.name = 'QuotaError'
    this.code = code
    this.status = details?.status
    this.retryAfterMs = details?.retryAfterMs
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, '')
}

function ownValue(record: Record<string, unknown>, normalizedKey: string): unknown {
  for (const [key, value] of Object.entries(record)) {
    if (normalizeKey(key) === normalizedKey) return value
  }
  return undefined
}

function field(record: Record<string, unknown> | null, ...names: string[]): unknown {
  if (!record) return undefined
  for (const name of names) {
    const value = ownValue(record, normalizeKey(name))
    if (value !== undefined && value !== null) return value
  }
  return undefined
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function toNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length === 0) return null
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function parseDateMs(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  const parsed = Date.parse(trimmed)
  return Number.isFinite(parsed) ? parsed : null
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

const CONTROL_KEY_FIELDS: Record<string, true> = { controlkey: true }
const WORKSPACE_ID_FIELDS: Record<string, true> = { workspaceid: true, defaultworkspaceid: true }
const API_URL_FIELDS: Record<string, true> = { apiurl: true, apibaseurl: true }

function findStringByKeys(value: unknown, keys: Readonly<Record<string, true>>, maxDepth = 6): string | null {
  const visit = (node: unknown, depth: number): string | null => {
    if (depth > maxDepth || node === null || typeof node !== 'object') return null
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = visit(item, depth + 1)
        if (found) return found
      }
      return null
    }
    const record = node as Record<string, unknown>
    for (const [key, candidate] of Object.entries(record)) {
      if (keys[normalizeKey(key)] !== true) continue
      const text = nonEmptyString(candidate)
      if (text) return text
    }
    for (const candidate of Object.values(record)) {
      const found = visit(candidate, depth + 1)
      if (found) return found
    }
    return null
  }
  return visit(value, 0)
}

function findNestedWorkspaceId(value: unknown, maxDepth = 6): string | null {
  const visit = (node: unknown, depth: number): string | null => {
    if (depth > maxDepth || node === null || typeof node !== 'object') return null
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = visit(item, depth + 1)
        if (found) return found
      }
      return null
    }
    const record = node as Record<string, unknown>
    for (const [key, candidate] of Object.entries(record)) {
      if (normalizeKey(key) === 'workspace' && isRecord(candidate)) {
        const id = nonEmptyString(field(candidate, 'id', 'workspaceId', 'workspace_id'))
        if (id) return id
      }
    }
    for (const candidate of Object.values(record)) {
      const found = visit(candidate, depth + 1)
      if (found) return found
    }
    return null
  }
  return visit(value, 0)
}

function hasControlKey(record: Record<string, unknown>): boolean {
  return nonEmptyString(field(record, 'controlKey', 'control_key')) !== null || findStringByKeys(record, CONTROL_KEY_FIELDS, 2) !== null
}

function selectProfile(raw: Record<string, unknown>): Record<string, unknown> | null {
  const profiles = ownValue(raw, 'profiles')
  if (!isRecord(profiles)) return null
  const activeName = nonEmptyString(ownValue(raw, 'activeprofile') ?? ownValue(raw, 'currentprofile') ?? ownValue(raw, 'defaultprofile'))
  if (activeName) {
    const activeProfile = ownValue(profiles, normalizeKey(activeName))
    if (isRecord(activeProfile) && hasControlKey(activeProfile)) return activeProfile
  }
  const prod = ownValue(profiles, 'prod')
  if (isRecord(prod) && hasControlKey(prod)) return prod
  let first: Record<string, unknown> | null = null
  for (const value of Object.values(profiles)) {
    if (!isRecord(value)) continue
    if (!first) first = value
    if (hasControlKey(value)) return value
  }
  if (isRecord(prod)) return prod
  return first
}

export function parseOpenDesignConfig(raw: unknown): ParsedConfig {
  if (!isRecord(raw)) throw new QuotaError('invalid_config', 'OpenDesign config must be a JSON object.')
  const profile = selectProfile(raw)
  const scopes: Record<string, unknown>[] = profile ? [profile, raw] : [raw]

  let controlKey: string | null = null
  for (const scope of scopes) {
    const candidate = nonEmptyString(field(scope, 'controlKey', 'control_key'))
    if (candidate) {
      controlKey = candidate
      break
    }
  }
  controlKey ??= findStringByKeys(raw, CONTROL_KEY_FIELDS)
  if (!controlKey) throw new QuotaError('missing_key', 'No controlKey found in the OpenDesign config file.')

  let workspaceId: string | null = null
  for (const scope of scopes) {
    const candidate = nonEmptyString(field(scope, 'workspaceId', 'workspace_id', 'defaultWorkspaceId', 'default_workspace_id'))
    if (candidate) {
      workspaceId = candidate
      break
    }
  }
  workspaceId ??= findStringByKeys(raw, WORKSPACE_ID_FIELDS) ?? findNestedWorkspaceId(raw)

  let apiUrl: string | null = null
  for (const scope of scopes) {
    const candidate = nonEmptyString(field(scope, 'apiUrl', 'api_url', 'apiBaseUrl', 'api_base_url'))
    if (candidate) {
      apiUrl = candidate
      break
    }
  }
  apiUrl ??= findStringByKeys(raw, API_URL_FIELDS)

  return { controlKey, workspaceId, apiUrl }
}

export function expandHomePath(input: string, home: string): string {
  const trimmed = input.trim()
  const value = trimmed.length > 0 ? trimmed : DEFAULT_CONFIG_PATH
  if (value === '~') return home
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    const rest = value.slice(2).replace(/^[\\/]+/, '')
    const sep = home.includes('\\') && !home.includes('/') ? '\\' : '/'
    const normalizedRest = rest.replace(/[\\/]+/g, sep)
    return `${home.replace(/[\\/]+$/, '')}${sep}${normalizedRest}`
  }
  return value
}

export function pickWorkspaceId(payload: unknown): string | null {
  let items: unknown[] = []
  if (Array.isArray(payload)) {
    items = payload
  } else if (isRecord(payload)) {
    const candidate = field(payload, 'items', 'workspaces')
    if (Array.isArray(candidate)) items = candidate
  }
  const entries: { id: string; isDefault: boolean; active: boolean }[] = []
  for (const item of items) {
    if (!isRecord(item)) continue
    const id = nonEmptyString(field(item, 'workspaceId', 'workspace_id', 'id'))
    if (!id) continue
    const state = nonEmptyString(field(item, 'lifecycleState', 'lifecycle_state', 'status'))?.toLowerCase() ?? null
    const active = state === null || state === 'active'
    const isDefault = field(item, 'isDefault', 'is_default') === true
    entries.push({ id, isDefault, active })
  }
  const pick =
    entries.find((entry) => entry.active && entry.isDefault) ??
    entries.find((entry) => entry.active) ??
    entries.find((entry) => entry.isDefault) ??
    entries[0]
  return pick?.id ?? null
}

function classifyWindow(record: Record<string, unknown>, index: number): WindowKey | null {
  const seconds = toNumber(field(record, 'durationSeconds', 'duration_seconds', 'duration'))
  if (seconds !== null) {
    if (seconds >= 2 * 86400) return 'sevenDay'
    if (seconds >= 3 * 3600 && seconds <= 12 * 3600) return 'fiveHour'
  }
  const hints = [
    field(record, 'policyId', 'policy_id'),
    field(record, 'name'),
    field(record, 'key'),
    field(record, 'label')
  ]
    .filter((value): value is string => typeof value === 'string')
    .join(' ')
    .toLowerCase()
  if (/(^|[^0-9])7d([^0-9]|$)|week|604800/.test(hints)) return 'sevenDay'
  if (/(^|[^0-9])5h([^0-9]|$)|five.?hour|18000/.test(hints)) return 'fiveHour'
  if (index === 0) return 'fiveHour'
  if (index === 1) return 'sevenDay'
  return null
}

function parseWindowRecord(record: Record<string, unknown>, key: WindowKey): QuotaWindow | null {
  const limitCredits = toNumber(field(record, 'limitCredits', 'limit_credits', 'limit'))
  if (limitCredits === null || limitCredits < 0) return null
  const usedRaw = toNumber(field(record, 'usedCredits', 'used_credits', 'used'))
  const remainingRaw = toNumber(field(record, 'remainingCredits', 'remaining_credits', 'remaining'))
  if (usedRaw === null && remainingRaw === null) return null
  let usedCredits = usedRaw ?? limitCredits - (remainingRaw ?? 0)
  let remainingCredits = remainingRaw ?? limitCredits - usedCredits
  usedCredits = clamp(usedCredits, 0, limitCredits)
  remainingCredits = clamp(remainingCredits, 0, limitCredits)
  const durationSeconds = toNumber(field(record, 'durationSeconds', 'duration_seconds', 'duration')) ?? (key === 'fiveHour' ? 18000 : 604800)
  const windowStart = parseDateMs(field(record, 'windowStart', 'window_start'))
  let resetsAt = parseDateMs(field(record, 'resetsAt', 'resets_at', 'resetAt', 'reset_at'))
  if (resetsAt === null && windowStart !== null) resetsAt = windowStart + durationSeconds * 1000
  const remainingPercent = limitCredits > 0 ? round1(clamp((remainingCredits / limitCredits) * 100, 0, 100)) : 0
  const usedPercent = limitCredits > 0 ? round1(clamp((usedCredits / limitCredits) * 100, 0, 100)) : 0
  return {
    key,
    durationSeconds,
    usedCredits,
    limitCredits,
    remainingCredits,
    remainingPercent,
    usedPercent,
    resetsAt,
    windowStart
  }
}

export function parsePreflight(raw: unknown): ParsedPreflight {
  if (!isRecord(raw)) throw new QuotaError('invalid_response', 'OpenDesign preflight response must be a JSON object.')
  const planRaw = field(raw, 'codingPlan', 'coding_plan')
  const plan = isRecord(planRaw) ? planRaw : null
  let fiveHour: QuotaWindow | null = null
  let sevenDay: QuotaWindow | null = null
  const windowsRaw = field(plan, 'windows') ?? field(raw, 'windows')
  if (Array.isArray(windowsRaw)) {
    for (let index = 0; index < windowsRaw.length; index += 1) {
      const candidate = windowsRaw[index]
      if (!isRecord(candidate)) continue
      const key = classifyWindow(candidate, index)
      if (!key) continue
      if (key === 'fiveHour' && !fiveHour) fiveHour = parseWindowRecord(candidate, key)
      if (key === 'sevenDay' && !sevenDay) sevenDay = parseWindowRecord(candidate, key)
    }
  } else if (isRecord(windowsRaw)) {
    const fiveRaw = field(windowsRaw, 'fiveHour', 'five_hour', '5h', 'fiveHourWindow')
    if (isRecord(fiveRaw)) fiveHour = parseWindowRecord(fiveRaw, 'fiveHour')
    const sevenRaw = field(windowsRaw, 'sevenDay', 'seven_day', '7d', 'sevenDayWindow')
    if (isRecord(sevenRaw)) sevenDay = parseWindowRecord(sevenRaw, 'sevenDay')
  }
  const eligibleRaw = field(plan, 'eligible') ?? field(raw, 'eligible')
  const modelCoveredRaw = field(raw, 'modelCovered', 'model_covered')
  return {
    workspaceId: nonEmptyString(field(raw, 'workspaceId', 'workspace_id')) ?? nonEmptyString(field(plan, 'workspaceId', 'workspace_id')),
    balanceUsd: toNumber(field(raw, 'balanceUsd', 'balance_usd')),
    planTier: nonEmptyString(field(plan, 'tier') ?? field(raw, 'tier')),
    eligible: typeof eligibleRaw === 'boolean' ? eligibleRaw : null,
    funding: nonEmptyString(field(raw, 'funding')),
    modelCovered: typeof modelCoveredRaw === 'boolean' ? modelCoveredRaw : null,
    generatedAt: parseDateMs(field(raw, 'generatedAt', 'generated_at') ?? field(plan, 'generatedAt', 'generated_at')),
    fiveHour,
    sevenDay
  }
}

export function parseWallet(raw: unknown): ParsedWallet | null {
  if (raw === null || raw === undefined) return null
  if (!isRecord(raw)) throw new QuotaError('invalid_response', 'OpenDesign wallet response must be a JSON object.')
  return {
    workspaceId: nonEmptyString(field(raw, 'workspaceId', 'workspace_id')),
    balanceUsd: toNumber(field(raw, 'balanceUsd', 'balance_usd', 'balance')),
    expiresAt: parseDateMs(field(raw, 'expiresAt', 'expires_at')),
    updatedAt: parseDateMs(field(raw, 'updatedAt', 'updated_at'))
  }
}

export function computeMinRemainingPercent(fiveHour: QuotaWindow | null, sevenDay: QuotaWindow | null): number | null {
  const values: number[] = []
  if (fiveHour) values.push(fiveHour.remainingPercent)
  if (sevenDay) values.push(sevenDay.remainingPercent)
  return values.length > 0 ? Math.min(...values) : null
}

export function computeTone(minRemainingPercent: number | null): QuotaTone {
  if (minRemainingPercent === null || !Number.isFinite(minRemainingPercent)) return 'default'
  if (minRemainingPercent <= ERROR_THRESHOLD_PERCENT) return 'error'
  if (minRemainingPercent <= WARNING_THRESHOLD_PERCENT) return 'warning'
  return 'default'
}

export function toStatusBarTone(tone: QuotaTone): HostTone {
  if (tone === 'error') return 'danger'
  if (tone === 'warning') return 'warning'
  return 'neutral'
}

export function buildSnapshot(
  preflightRaw: unknown,
  walletRaw: unknown,
  options: { workspaceId?: string | null; now: number }
): QuotaSnapshot {
  const preflight = parsePreflight(preflightRaw)
  const wallet = parseWallet(walletRaw)
  const workspaceId = nonEmptyString(options.workspaceId) ?? preflight.workspaceId ?? wallet?.workspaceId ?? null
  if (!workspaceId) throw new QuotaError('invalid_response', 'OpenDesign API response did not include a workspace id.')
  const minRemainingPercent = computeMinRemainingPercent(preflight.fiveHour, preflight.sevenDay)
  const tone = computeTone(minRemainingPercent)
  return {
    workspaceId,
    planTier: preflight.planTier,
    planEligible: preflight.eligible,
    funding: preflight.funding,
    modelCovered: preflight.modelCovered,
    fiveHour: preflight.fiveHour,
    sevenDay: preflight.sevenDay,
    wallet: {
      balanceUsd: wallet?.balanceUsd ?? preflight.balanceUsd ?? 0,
      expiresAt: wallet?.expiresAt ?? null,
      updatedAt: wallet?.updatedAt ?? null
    },
    minRemainingPercent,
    tone,
    fetchedAt: options.now,
    generatedAt: preflight.generatedAt
  }
}

export function isQuotaSnapshot(value: unknown): value is QuotaSnapshot {
  if (!isRecord(value)) return false
  if (typeof value.workspaceId !== 'string' || value.workspaceId.length === 0) return false
  if (!isFiniteNumber(value.fetchedAt)) return false
  if (!isTimestampOrNull(value.generatedAt)) return false
  const tone = value.tone
  if (tone !== 'default' && tone !== 'warning' && tone !== 'error') return false
  if (!isNullableString(value.planTier) || !isNullableString(value.funding)) return false
  if (value.planEligible !== null && typeof value.planEligible !== 'boolean') return false
  if (value.modelCovered !== null && typeof value.modelCovered !== 'boolean') return false
  if (value.fiveHour !== null && !isQuotaWindow(value.fiveHour, 'fiveHour')) return false
  if (value.sevenDay !== null && !isQuotaWindow(value.sevenDay, 'sevenDay')) return false
  if (!isWalletInfo(value.wallet)) return false
  if (value.minRemainingPercent !== null && !isPercent(value.minRemainingPercent)) return false
  return true
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isPercent(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0 && value <= 100
}

function isTimestampOrNull(value: unknown): value is number | null {
  return value === null || (isFiniteNumber(value) && value > 0)
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isQuotaWindow(value: unknown, expectedKey: WindowKey): value is QuotaWindow {
  if (!isRecord(value)) return false
  if (value.key !== expectedKey) return false
  if (!isFiniteNumber(value.durationSeconds) || value.durationSeconds < 0) return false
  if (!isFiniteNumber(value.usedCredits) || value.usedCredits < 0) return false
  if (!isFiniteNumber(value.limitCredits) || value.limitCredits < 0) return false
  if (!isFiniteNumber(value.remainingCredits) || value.remainingCredits < 0) return false
  if (!isPercent(value.remainingPercent)) return false
  if (!isPercent(value.usedPercent)) return false
  if (!isTimestampOrNull(value.resetsAt)) return false
  if (!isTimestampOrNull(value.windowStart)) return false
  return true
}

function isWalletInfo(value: unknown): value is WalletInfo {
  if (!isRecord(value)) return false
  if (!isFiniteNumber(value.balanceUsd)) return false
  if (!isTimestampOrNull(value.expiresAt)) return false
  if (!isTimestampOrNull(value.updatedAt)) return false
  return true
}

export function formatPercent(value: number): string {
  if (!Number.isFinite(value)) return '0%'
  const rounded = round1(value)
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`
}

export function formatCredits(value: number): string {
  if (!Number.isFinite(value)) return '0'
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(value)
}

export function formatUsd(value: number): string {
  if (!Number.isFinite(value)) return '$0.00'
  return `$${value.toFixed(2)}`
}

export function formatWindowName(key: WindowKey): string {
  return key === 'fiveHour' ? '5-hour window' : '7-day window'
}

export function formatWindowShort(key: WindowKey): string {
  return key === 'fiveHour' ? '5h' : '7d'
}

export function formatUtcTime(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return 'unknown'
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

const UNSAFE_DISPLAY_CHARS = /(?![\u200c\u200d])[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu
const LINE_BREAK_CHARS = /[\t\n\v\f\r\u0085\u2028\u2029]+/g

export function normalizeDisplayText(text: string, maxLength: number): string {
  const cleaned = text.replace(LINE_BREAK_CHARS, ' ').replace(UNSAFE_DISPLAY_CHARS, '').replace(/ {2,}/g, ' ').trim()
  if (cleaned.length <= maxLength) return cleaned
  return `${cleaned.slice(0, maxLength - 1)}…`
}

export function truncateTooltip(text: string): string {
  return normalizeDisplayText(text, MAX_TOOLTIP_LENGTH)
}

export function formatWindowSummary(window: QuotaWindow): string {
  const reset = window.resetsAt !== null ? `, resets ${formatUtcTime(window.resetsAt)}` : ''
  return `${formatPercent(window.usedPercent)} used (${formatPercent(window.remainingPercent)} left${reset})`
}

export function formatStatusBarText(snapshot: QuotaSnapshot): string {
  if (snapshot.sevenDay) return normalizeDisplayText(`OD ${formatPercent(snapshot.sevenDay.usedPercent)}`, MAX_STATUS_BAR_TEXT_LENGTH)
  if (snapshot.fiveHour) return normalizeDisplayText(`OD ${formatPercent(snapshot.fiveHour.usedPercent)}`, MAX_STATUS_BAR_TEXT_LENGTH)
  return 'OD --'
}

export function formatStatusBarTooltip(snapshot: QuotaSnapshot): string {
  const parts: string[] = []
  parts.push(snapshot.planTier ? `OpenDesign ${snapshot.planTier} plan` : 'OpenDesign quota')
  if (snapshot.sevenDay) parts.push(`7d ${formatWindowSummary(snapshot.sevenDay)}`)
  if (snapshot.fiveHour) parts.push(`5h ${formatWindowSummary(snapshot.fiveHour)}`)
  const expiry = snapshot.wallet.expiresAt !== null ? `, expires ${formatUtcTime(snapshot.wallet.expiresAt)}` : ''
  parts.push(`Wallet ${formatUsd(snapshot.wallet.balanceUsd)}${expiry}`)
  parts.push(`Updated ${formatUtcTime(snapshot.fetchedAt)}`)
  return truncateTooltip(parts.join(' · '))
}

export function sanitizeText(text: string, secret?: string | null): string {
  if (!secret) return text
  return text.split(secret).join('[redacted]')
}

export function normalizePollIntervalSeconds(value: unknown): number {
  const numeric = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN
  if (!Number.isFinite(numeric) || numeric <= 0) return DEFAULT_POLL_INTERVAL_SECONDS
  return Math.min(MAX_POLL_INTERVAL_SECONDS, Math.max(MIN_POLL_INTERVAL_SECONDS, Math.round(numeric)))
}

export function clampRetryAfterMs(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.round(value)))
}
