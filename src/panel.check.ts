import { defineCheck } from 'orca/testing'
import { computeTone, type QuotaSnapshot, type QuotaState, type QuotaWindow } from './quota'

const now = Date.now()
const hour = 3_600_000
const day = 86_400_000

const missingConfigSettings = {
  configPath: '/__opendesign_quota_check_missing__/config.json',
  pollIntervalSeconds: 3600
}

function makeWindow(key: 'fiveHour' | 'sevenDay', used: number, limit: number): QuotaWindow {
  const remaining = limit - used
  const percent = Math.round((remaining / limit) * 1000) / 10
  return {
    key,
    durationSeconds: key === 'fiveHour' ? 18000 : 604800,
    usedCredits: used,
    limitCredits: limit,
    remainingCredits: remaining,
    remainingPercent: percent,
    usedPercent: Math.round((used / limit) * 1000) / 10,
    resetsAt: key === 'fiveHour' ? now + 3 * hour : now + 5 * day,
    windowStart: key === 'fiveHour' ? now - 2 * hour : now - 2 * day
  }
}

function makeSnapshot(fivePercentUsed: number, sevenPercentUsed: number, balanceUsd: number): QuotaSnapshot {
  const fiveHour = makeWindow('fiveHour', fivePercentUsed, 50000)
  const sevenDay = makeWindow('sevenDay', sevenPercentUsed, 150000)
  const minRemainingPercent = Math.min(fiveHour.remainingPercent, sevenDay.remainingPercent)
  const tone = computeTone(minRemainingPercent)
  return {
    workspaceId: 'ws-check',
    planTier: 'go',
    planEligible: true,
    funding: 'coding_plan',
    modelCovered: true,
    fiveHour,
    sevenDay,
    wallet: {
      balanceUsd,
      expiresAt: now + 30 * day,
      updatedAt: now - 60_000
    },
    minRemainingPercent,
    tone,
    fetchedAt: now - 60_000,
    generatedAt: now - 60_000
  }
}

function makeState(snapshot: QuotaSnapshot | null, error: QuotaState['error']): QuotaState {
  return {
    snapshot,
    error,
    updatedAt: snapshot ? snapshot.fetchedAt : null,
    lastAttemptAt: now - 30_000,
    refreshing: false
  }
}

const healthyState = makeState(makeSnapshot(5000, 15000, 1), null)
const lowQuotaState = makeState(makeSnapshot(41000, 100000, 0.42), null)
const errorState = makeState(null, {
  code: 'missing_config',
  message: 'OpenDesign config file not found: /__opendesign_quota_check_missing__/config.json'
})
const staleErrorState = makeState(makeSnapshot(25000, 40000, 1), {
  code: 'unauthorized',
  message: 'OpenDesign rejected the controlKey (HTTP 401). Check the OpenDesign config file.',
  status: 401
})

export default defineCheck({
  healthy: {
    settings: { ...missingConfigSettings },
    requests: { 'quota.get': healthyState, 'quota.refresh': healthyState }
  },
  lowQuota: {
    settings: { ...missingConfigSettings },
    requests: { 'quota.get': lowQuotaState, 'quota.refresh': lowQuotaState }
  },
  error: {
    settings: { ...missingConfigSettings },
    requests: { 'quota.get': errorState, 'quota.refresh': errorState }
  },
  staleError: {
    settings: { ...missingConfigSettings },
    requests: { 'quota.get': staleErrorState, 'quota.refresh': staleErrorState }
  }
})
