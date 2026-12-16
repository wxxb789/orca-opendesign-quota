import { assert, test } from 'orca/testing'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as client from './opendesign'
import {
  QuotaError,
  buildSnapshot,
  clampRetryAfterMs,
  computeMinRemainingPercent,
  computeTone,
  expandHomePath,
  formatCredits,
  formatPercent,
  formatStatusBarText,
  formatStatusBarTooltip,
  formatUsd,
  formatUtcTime,
  formatWindowSummary,
  isQuotaSnapshot,
  normalizeDisplayText,
  normalizePollIntervalSeconds,
  parseOpenDesignConfig,
  parsePreflight,
  parseWallet,
  pickWorkspaceId,
  sanitizeText,
  toStatusBarTone,
  truncateTooltip
} from './quota'
import type { FetchLike } from './opendesign'

const SECRET = 'od_test_control_key_7f3a9c2e'

const PREFLIGHT_FIXTURE = {
  schemaVersion: 1,
  workspaceId: 'ws-default',
  workspaceMemberId: 'member-1',
  modelId: null,
  generatedAt: '2026-12-15T06:38:11.549Z',
  balanceUsd: '1.0000',
  codingPlan: {
    workspaceId: 'ws-default',
    generatedAt: '2026-12-15T06:38:11.517Z',
    eligible: true,
    tier: 'go',
    windows: [
      {
        policyId: 'model_limit_policy_ixbr9h9o2rh00ih9cicbtarw',
        durationSeconds: 18000,
        resetMode: 'anchored_recurring',
        usedCredits: '0',
        limitCredits: '50000',
        remainingCredits: '50000',
        windowStart: '2026-12-15T04:27:27.000Z',
        resetsAt: '2026-12-15T09:27:27.000Z'
      },
      {
        policyId: 'model_limit_policy_c89t0x4szgim022zd4zywys5',
        durationSeconds: 604800,
        resetMode: 'anchored_recurring',
        usedCredits: '1',
        limitCredits: '150000',
        remainingCredits: '149999',
        windowStart: '2026-12-14T13:27:27.000Z',
        resetsAt: '2026-12-21T13:27:27.000Z'
      }
    ]
  },
  modelCovered: true,
  funding: 'coding_plan',
  apiWalletEnabled: false
}

const WALLET_FIXTURE = {
  balanceUsd: '1.0000',
  expiresAt: '2027-01-14T13:27:27.000Z',
  updatedAt: '2026-12-14T13:28:34.176Z',
  billingScopeVersion: 2,
  workspaceId: 'ws-default',
  workspaceMemberId: 'member-1'
}

function lowPreflight(usedFive: number, usedSeven: number) {
  return {
    workspaceId: 'ws-low',
    generatedAt: '2026-12-15T06:38:11.549Z',
    balanceUsd: '0.4200',
    codingPlan: {
      tier: 'go',
      eligible: true,
      windows: [
        { durationSeconds: 18000, usedCredits: String(usedFive), limitCredits: '50000', remainingCredits: String(50000 - usedFive), resetsAt: '2026-12-15T09:27:27.000Z' },
        { durationSeconds: 604800, usedCredits: String(usedSeven), limitCredits: '150000', remainingCredits: String(150000 - usedSeven), resetsAt: '2026-12-21T13:27:27.000Z' }
      ]
    }
  }
}

async function makeTempConfig(contents: unknown): Promise<{ dir: string; path: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'orca-opendesign-quota-test-'))
  const path = join(dir, 'config.json')
  await writeFile(path, JSON.stringify(contents))
  return { dir, path }
}

async function cleanupDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true })
}

test('parses the observed profiles.prod config and workspace id variants without leaking the key', () => {
  const parsed = parseOpenDesignConfig({
    profiles: {
      prod: {
        controlKey: SECRET,
        apiUrl: 'https://amr-api.open-design.ai',
        user: { id: 'user-1' }
      }
    }
  })
  assert.deepEqual(parsed, { controlKey: SECRET, workspaceId: null, apiUrl: 'https://amr-api.open-design.ai' })

  assert.deepEqual(
    parseOpenDesignConfig({ profiles: { prod: { controlKey: SECRET, workspace_id: 'ws_snake' } } }),
    { controlKey: SECRET, workspaceId: 'ws_snake', apiUrl: null }
  )

  assert.deepEqual(
    parseOpenDesignConfig({ profiles: { prod: { controlKey: SECRET, workspace: { id: 'ws_nested' } } } }),
    { controlKey: SECRET, workspaceId: 'ws_nested', apiUrl: null }
  )

  assert.deepEqual(
    parseOpenDesignConfig({
      activeProfile: 'staging',
      profiles: {
        prod: { controlKey: 'prod-key' },
        staging: { controlKey: 'stage-key', workspaceId: 'ws-stage', apiBaseUrl: 'https://staging.example' }
      }
    }),
    { controlKey: 'stage-key', workspaceId: 'ws-stage', apiUrl: 'https://staging.example' }
  )

  assert.deepEqual(parseOpenDesignConfig({ controlKey: 'top-key', workspaceId: 'ws-top' }), {
    controlKey: 'top-key',
    workspaceId: 'ws-top',
    apiUrl: null
  })
})

test('missing or invalid config rejects with a coded error', () => {
  assert.throws(() => parseOpenDesignConfig({ profiles: { prod: { workspaceId: 'ws-only' } } }), (error: unknown) => {
    assert.ok(error instanceof QuotaError)
    assert.equal(error.code, 'missing_key')
    return true
  })
  assert.throws(() => parseOpenDesignConfig({ profiles: { prod: { controlKeyId: 'not-a-key' } } }), /controlKey/)
  assert.throws(() => parseOpenDesignConfig(null), /JSON object/)
})

test('expands home paths cross-platform', () => {
  assert.equal(expandHomePath('~/.amr/config.json', '/home/me'), '/home/me/.amr/config.json')
  assert.equal(expandHomePath('', '/home/me'), '/home/me/.amr/config.json')
  assert.equal(expandHomePath('~/.amr/config.json', 'C:\\Users\\example'), 'C:\\Users\\example\\.amr\\config.json')
  assert.equal(expandHomePath('C:\\custom\\config.json', '/home/me'), 'C:\\custom\\config.json')
})

test('picks the default active workspace id from list responses', () => {
  assert.equal(
    pickWorkspaceId({
      items: [
        { workspaceId: 'ws-first', isDefault: false, lifecycleState: 'active' },
        { workspaceId: 'ws-default', isDefault: true, lifecycleState: 'active' }
      ]
    }),
    'ws-default'
  )
  assert.equal(
    pickWorkspaceId({
      items: [
        { workspace_id: 'ws-dead', is_default: true, lifecycle_state: 'removed' },
        { workspace_id: 'ws-live', is_default: false, lifecycle_state: 'active' }
      ]
    }),
    'ws-live'
  )
  assert.equal(pickWorkspaceId([{ workspaceId: 'ws-array' }]), 'ws-array')
  assert.equal(pickWorkspaceId({ items: [] }), null)
  assert.equal(pickWorkspaceId(null), null)
})

test('parses preflight windows, wallet and builds a healthy snapshot', () => {
  const snapshot = buildSnapshot(PREFLIGHT_FIXTURE, WALLET_FIXTURE, { workspaceId: 'ws-default', now: 1_000 })

  assert.equal(snapshot.workspaceId, 'ws-default')
  assert.equal(snapshot.planTier, 'go')
  assert.equal(snapshot.planEligible, true)
  assert.equal(snapshot.funding, 'coding_plan')
  assert.equal(snapshot.modelCovered, true)
  assert.equal(snapshot.fetchedAt, 1_000)
  assert.equal(snapshot.generatedAt, Date.parse('2026-12-15T06:38:11.549Z'))
  assert.ok(snapshot.fiveHour)
  assert.ok(snapshot.sevenDay)
  assert.equal(snapshot.fiveHour.durationSeconds, 18000)
  assert.equal(snapshot.fiveHour.usedCredits, 0)
  assert.equal(snapshot.fiveHour.limitCredits, 50000)
  assert.equal(snapshot.fiveHour.remainingCredits, 50000)
  assert.equal(snapshot.fiveHour.remainingPercent, 100)
  assert.equal(snapshot.fiveHour.resetsAt, Date.parse('2026-12-15T09:27:27.000Z'))
  assert.equal(snapshot.sevenDay.durationSeconds, 604800)
  assert.equal(snapshot.sevenDay.usedCredits, 1)
  assert.equal(snapshot.sevenDay.limitCredits, 150000)
  assert.equal(snapshot.sevenDay.remainingCredits, 149999)
  assert.equal(snapshot.sevenDay.remainingPercent, 100)
  assert.equal(snapshot.wallet.balanceUsd, 1)
  assert.equal(snapshot.wallet.expiresAt, Date.parse('2027-01-14T13:27:27.000Z'))
  assert.equal(snapshot.wallet.updatedAt, Date.parse('2026-12-14T13:28:34.176Z'))
  assert.equal(snapshot.minRemainingPercent, 100)
  assert.equal(snapshot.tone, 'default')
  assert.ok(!JSON.stringify(snapshot).includes(SECRET))
})

test('computes remaining percentages, reset fallbacks and clamping', () => {
  const parsed = parsePreflight({
    codingPlan: {
      eligible: false,
      windows: [
        { policyId: '5h', usedCredits: '100', limitCredits: '1000', windowStart: '2026-12-15T04:00:00.000Z' },
        { policyId: '7d', usedCredits: '60000', limitCredits: '50000', remainingCredits: '-5', resetsAt: '2026-12-21T13:27:27.000Z' }
      ]
    }
  })
  assert.equal(parsed.planTier, null)
  assert.equal(parsed.eligible, false)
  assert.ok(parsed.fiveHour)
  assert.ok(parsed.sevenDay)
  assert.equal(parsed.fiveHour.usedCredits, 100)
  assert.equal(parsed.fiveHour.remainingCredits, 900)
  assert.equal(parsed.fiveHour.remainingPercent, 90)
  assert.equal(parsed.fiveHour.resetsAt, Date.parse('2026-12-15T04:00:00.000Z') + 18000 * 1000)
  assert.equal(parsed.sevenDay.usedCredits, 50000)
  assert.equal(parsed.sevenDay.remainingCredits, 0)
  assert.equal(parsed.sevenDay.remainingPercent, 0)
  assert.equal(parsed.sevenDay.usedPercent, 100)

  const windowsObject = parsePreflight({
    windows: {
      fiveHour: { limit: 100, remaining: 25, durationSeconds: 18000 },
      sevenDay: { limit: 200, used: 50, durationSeconds: 604800 }
    }
  })
  assert.equal(windowsObject.fiveHour?.remainingPercent, 25)
  assert.equal(windowsObject.sevenDay?.remainingPercent, 75)
})

test('derives tone from the minimum remaining percentage and maps status bar tones', () => {
  const warning = buildSnapshot(lowPreflight(45000, 80000), WALLET_FIXTURE, { now: 10 })
  assert.equal(warning.fiveHour?.remainingPercent, 10)
  assert.equal(warning.sevenDay?.remainingPercent, 46.7)
  assert.equal(warning.minRemainingPercent, 10)
  assert.equal(warning.tone, 'warning')

  const critical = buildSnapshot(lowPreflight(48000, 20000), WALLET_FIXTURE, { now: 10 })
  assert.equal(critical.minRemainingPercent, 4)
  assert.equal(critical.tone, 'error')

  assert.equal(computeTone(null), 'default')
  assert.equal(computeTone(20.1), 'default')
  assert.equal(computeTone(20), 'warning')
  assert.equal(computeTone(5.1), 'warning')
  assert.equal(computeTone(5), 'error')
  assert.equal(computeTone(0), 'error')
  assert.equal(toStatusBarTone('default'), 'neutral')
  assert.equal(toStatusBarTone('warning'), 'warning')
  assert.equal(toStatusBarTone('error'), 'danger')
  assert.equal(computeMinRemainingPercent(null, null), null)
})

test('falls back to preflight balance when wallet is absent and validates responses', () => {
  const snapshot = buildSnapshot(PREFLIGHT_FIXTURE, null, { now: 5 })
  assert.equal(snapshot.wallet.balanceUsd, 1)
  assert.equal(snapshot.wallet.expiresAt, null)
  assert.equal(snapshot.wallet.updatedAt, null)
  assert.equal(parseWallet(null), null)
  assert.ok(parseWallet(WALLET_FIXTURE))
  assert.throws(() => parsePreflight('nope'), /preflight response/)
  assert.throws(() => parseWallet('nope'), /wallet response/)
  assert.throws(() => buildSnapshot({}, null, { now: 5 }), /workspace id/)
})

test('formats percentages, credits, USD, timestamps and status bar strings', () => {
  assert.equal(formatPercent(99.999), '100%')
  assert.equal(formatPercent(12.34), '12.3%')
  assert.equal(formatPercent(50), '50%')
  assert.equal(formatPercent(Number.NaN), '0%')
  assert.equal(formatCredits(50000), '50,000')
  assert.equal(formatCredits(1234.5), '1,234.5')
  assert.equal(formatUsd(1), '$1.00')
  assert.equal(formatUsd(0.42), '$0.42')
  assert.equal(formatUtcTime(Date.parse('2026-12-15T09:27:27.000Z')), '2026-12-15 09:27 UTC')
  assert.equal(formatUtcTime(null), 'unknown')

  const snapshot = buildSnapshot(lowPreflight(45000, 80000), WALLET_FIXTURE, { now: Date.parse('2026-12-15T06:38:11.000Z') })
  assert.equal(formatStatusBarText(snapshot), 'OD 53.3%')
  assert.equal(formatStatusBarText({ ...snapshot, sevenDay: null }), 'OD 90%')
  assert.equal(formatStatusBarText({ ...snapshot, fiveHour: null, sevenDay: null }), 'OD --')
  assert.equal(
    formatWindowSummary(snapshot.fiveHour!),
    '90% used (10% left, resets 2026-12-15 09:27 UTC)'
  )
  const tooltip = formatStatusBarTooltip(snapshot)
  assert.ok(tooltip.length <= 256)
  assert.ok(!/[\r\n\t\u0000-\u001f\u007f-\u009f]/.test(tooltip))
  assert.equal(tooltip, '7d 53.3% · 5h 90% · $1.00')
  assert.equal(formatStatusBarTooltip({ ...snapshot, fiveHour: null }), '7d 53.3% · $1.00')
  assert.equal(formatStatusBarTooltip({ ...snapshot, sevenDay: null, fiveHour: null }), '$1.00')
  assert.ok(!tooltip.includes(SECRET))
  assert.equal(normalizeDisplayText('line1\nline2\t\u0007\u202eend', 64), 'line1 line2 end')
  const longTooltip = truncateTooltip(`${'a'.repeat(300)}\n${'b'.repeat(40)}`)
  assert.equal(longTooltip.length, 256)
  assert.ok(longTooltip.endsWith('…'))
  assert.ok(!longTooltip.includes('\n'))
  assert.equal(sanitizeText(`before ${SECRET} after`, SECRET), 'before [redacted] after')
  assert.equal(sanitizeText('plain', SECRET), 'plain')
  assert.equal(sanitizeText(SECRET, null), SECRET)
})

test('normalizes poll intervals', () => {
  assert.equal(normalizePollIntervalSeconds(undefined), 300)
  assert.equal(normalizePollIntervalSeconds(null), 300)
  assert.equal(normalizePollIntervalSeconds(Number.NaN), 300)
  assert.equal(normalizePollIntervalSeconds(1), 60)
  assert.equal(normalizePollIntervalSeconds(30), 60)
  assert.equal(normalizePollIntervalSeconds(99999), 3600)
  assert.equal(normalizePollIntervalSeconds('120'), 120)
  assert.equal(normalizePollIntervalSeconds(72.6), 73)
  assert.equal(normalizePollIntervalSeconds(-1), 300)
})

test('clamps retryAfterMs to sane poll bounds', () => {
  assert.equal(clampRetryAfterMs(undefined), null)
  assert.equal(clampRetryAfterMs(null), null)
  assert.equal(clampRetryAfterMs(Number.NaN), null)
  assert.equal(clampRetryAfterMs(0), 1000)
  assert.equal(clampRetryAfterMs(500), 1000)
  assert.equal(clampRetryAfterMs(7000), 7000)
  assert.equal(clampRetryAfterMs(12_345_678), 3_600_000)
})

test('validates cached snapshots including nested windows and wallet', () => {
  const valid = buildSnapshot(PREFLIGHT_FIXTURE, WALLET_FIXTURE, { workspaceId: 'ws-valid', now: 1000 })
  assert.equal(isQuotaSnapshot(valid), true)
  assert.equal(isQuotaSnapshot(null), false)
  assert.equal(isQuotaSnapshot({ ...valid, fiveHour: null, sevenDay: null }), true)
  assert.equal(isQuotaSnapshot({ ...valid, fiveHour: { ...valid.fiveHour!, remainingPercent: 120 } }), false)
  assert.equal(isQuotaSnapshot({ ...valid, fiveHour: { ...valid.fiveHour!, remainingPercent: Number.NaN } }), false)
  assert.equal(isQuotaSnapshot({ ...valid, fiveHour: { ...valid.fiveHour!, limitCredits: '50000' } }), false)
  assert.equal(isQuotaSnapshot({ ...valid, sevenDay: { ...valid.sevenDay!, usedPercent: -1 } }), false)
  assert.equal(isQuotaSnapshot({ ...valid, sevenDay: { ...valid.sevenDay!, resetsAt: '2026-12-21T13:27:27.000Z' } }), false)
  assert.equal(isQuotaSnapshot({ ...valid, sevenDay: { ...valid.sevenDay!, key: 'fiveHour' } }), false)
  assert.equal(isQuotaSnapshot({ ...valid, sevenDay: { ...valid.sevenDay!, windowStart: undefined } }), false)
  assert.equal(isQuotaSnapshot({ ...valid, wallet: null }), false)
  assert.equal(isQuotaSnapshot({ ...valid, wallet: { ...valid.wallet, expiresAt: 'later' } }), false)
  assert.equal(isQuotaSnapshot({ ...valid, wallet: { ...valid.wallet, expiresAt: Number.POSITIVE_INFINITY } }), false)
  assert.equal(isQuotaSnapshot({ ...valid, wallet: { ...valid.wallet, expiresAt: null } }), true)
  assert.equal(isQuotaSnapshot({ ...valid, wallet: { ...valid.wallet, balanceUsd: '1.00' } }), false)
})

test('normalizes API base URLs and rejects insecure, credentialed, query and fragment URLs', () => {
  assert.equal(client.normalizeApiBaseUrl(undefined), 'https://amr-api.open-design.ai')
  assert.equal(client.normalizeApiBaseUrl('https://amr-api.open-design.ai/'), 'https://amr-api.open-design.ai')
  assert.equal(client.normalizeApiBaseUrl('https://staging.example/base/'), 'https://staging.example/base')
  assert.equal(client.normalizeApiBaseUrl('http://127.0.0.1:8080/'), 'http://127.0.0.1:8080')
  assert.equal(client.normalizeApiBaseUrl('http://localhost:3000'), 'http://localhost:3000')
  assert.equal(client.normalizeApiBaseUrl('http://[::1]:3000/'), 'http://[::1]:3000')

  const rejected = [
    'http://example.com',
    'http://127.0.0.1.evil.example',
    'http://localhost.evil.example',
    'https://user:pass@example.com',
    'https://user@example.com',
    'http://user:pass@127.0.0.1:8080',
    'https://example.com?token=1',
    'https://example.com/?',
    'https://example.com#fragment',
    'ftp://example.com',
    'not-a-url'
  ]
  for (const rejectedUrl of rejected) {
    assert.throws(() => client.normalizeApiBaseUrl(rejectedUrl), (error: unknown) => {
      assert.ok(error instanceof QuotaError)
      assert.equal(error.code, 'invalid_config')
      return true
    })
  }
})

test('rejects unsafe API base URLs before any fetch carrying the bearer key', async () => {
  const config = await makeTempConfig({ profiles: { prod: { controlKey: SECRET, workspaceId: 'ws-safe' } } })
  let fetchCalls = 0
  const fetchImpl: FetchLike = async () => {
    fetchCalls += 1
    return { ok: true, status: 200, json: async () => ({}) }
  }
  try {
    for (const rejectedUrl of [
      'http://example.com',
      'https://user:pass@api.example',
      'https://api.example?x=1',
      'https://api.example#fragment'
    ]) {
      await assert.rejects(
        () => client.fetchQuotaSnapshot({ configPath: config.path, apiBaseUrl: rejectedUrl, fetchImpl }),
        (error: unknown) => {
          assert.ok(error instanceof QuotaError)
          assert.equal(error.code, 'invalid_config')
          assert.ok(!error.message.includes(SECRET))
          return true
        }
      )
    }
    assert.equal(fetchCalls, 0)
  } finally {
    await cleanupDir(config.dir)
  }
})

test('degrades gracefully when wallet balance fails but preflight succeeds', async () => {
  const config = await makeTempConfig({ profiles: { prod: { controlKey: SECRET, workspaceId: 'ws-wallet' } } })
  try {
    const makeFetch = (mode: 'status' | 'network', status = 500): FetchLike =>
      async (url) => {
        if (url.endsWith('/billing/preflight')) {
          return { ok: true, status: 200, json: async () => PREFLIGHT_FIXTURE }
        }
        if (url.endsWith('/wallet/balance')) {
          if (mode === 'network') throw new Error('wallet socket failed')
          return { ok: false, status, json: async () => ({}) }
        }
        return { ok: false, status: 404, json: async () => ({}) }
      }
    const cases: { mode: 'status' | 'network'; status: number }[] = [
      { mode: 'status', status: 500 },
      { mode: 'status', status: 404 },
      { mode: 'network', status: 0 }
    ]
    for (const testCase of cases) {
      const snapshot = await client.fetchQuotaSnapshot({
        configPath: config.path,
        apiBaseUrl: 'https://api.example',
        fetchImpl: makeFetch(testCase.mode, testCase.status),
        now: () => 11
      })
      assert.equal(snapshot.workspaceId, 'ws-wallet')
      assert.equal(snapshot.fiveHour?.remainingPercent, 100)
      assert.equal(snapshot.sevenDay?.remainingPercent, 100)
      assert.equal(snapshot.wallet.balanceUsd, 1)
      assert.equal(snapshot.wallet.expiresAt, null)
      assert.equal(snapshot.wallet.updatedAt, null)
      assert.equal(snapshot.tone, 'default')
    }
  } finally {
    await cleanupDir(config.dir)
  }
})

test('still fails on wallet 401 and 403 auth errors', async () => {
  const config = await makeTempConfig({ profiles: { prod: { controlKey: SECRET, workspaceId: 'ws-wallet-auth' } } })
  try {
    const cases: { status: number; code: string }[] = [
      { status: 401, code: 'unauthorized' },
      { status: 403, code: 'forbidden' }
    ]
    for (const testCase of cases) {
      const fetchImpl: FetchLike = async (url) => {
        if (url.endsWith('/billing/preflight')) {
          return { ok: true, status: 200, json: async () => PREFLIGHT_FIXTURE }
        }
        return { ok: false, status: testCase.status, json: async () => ({}) }
      }
      await assert.rejects(
        () =>
          client.fetchQuotaSnapshot({
            configPath: config.path,
            apiBaseUrl: 'https://api.example',
            fetchImpl
          }),
        (error: unknown) => {
          assert.ok(error instanceof QuotaError)
          assert.equal(error.code, testCase.code)
          assert.equal(error.status, testCase.status)
          assert.ok(!error.message.includes(SECRET))
          return true
        }
      )
    }
  } finally {
    await cleanupDir(config.dir)
  }
})

test('fetches workspace, preflight and wallet from a loopback API with bearer auth', async () => {
  const requests: { url: string; auth: string | undefined }[] = []
  const server = createServer((request, response) => {
    const url = request.url ?? ''
    const auth = request.headers.authorization
    requests.push({ url, auth: typeof auth === 'string' ? auth : undefined })
    response.setHeader('content-type', 'application/json')
    if (url === '/api/v1/workspaces') {
      response.end(
        JSON.stringify({
          items: [
            { workspaceId: 'ws-first', isDefault: false, lifecycleState: 'active' },
            { workspaceId: 'ws-default', isDefault: true, lifecycleState: 'active' }
          ]
        })
      )
      return
    }
    if (url === '/api/v1/workspaces/ws-default/billing/preflight') {
      response.end(JSON.stringify(PREFLIGHT_FIXTURE))
      return
    }
    if (url === '/api/v1/workspaces/ws-default/wallet/balance') {
      response.end(JSON.stringify(WALLET_FIXTURE))
      return
    }
    response.statusCode = 404
    response.end(JSON.stringify({ error: 'not found' }))
  })
  const listening = Promise.withResolvers<void>()
  server.listen(0, '127.0.0.1', () => listening.resolve())
  await listening.promise
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const baseUrl = `http://127.0.0.1:${address.port}`
  const config = await makeTempConfig({ profiles: { prod: { controlKey: SECRET } } })
  try {
    const snapshot = await client.fetchQuotaSnapshot({
      configPath: config.path,
      apiBaseUrl: baseUrl,
      now: () => 42
    })
    assert.equal(snapshot.workspaceId, 'ws-default')
    assert.equal(snapshot.fetchedAt, 42)
    assert.equal(snapshot.fiveHour?.remainingPercent, 100)
    assert.equal(snapshot.wallet.balanceUsd, 1)
    assert.deepEqual(
      requests.map((entry) => entry.url),
      [
        '/api/v1/workspaces',
        '/api/v1/workspaces/ws-default/billing/preflight',
        '/api/v1/workspaces/ws-default/wallet/balance'
      ]
    )
    assert.ok(requests.every((entry) => entry.auth === `Bearer ${SECRET}`))
    assert.ok(!JSON.stringify(snapshot).includes(SECRET))
  } finally {
    const closed = Promise.withResolvers<void>()
    server.close(() => closed.resolve())
    await closed.promise
    await cleanupDir(config.dir)
  }
})

test('uses config workspaceId without calling the workspace list', async () => {
  const requests: string[] = []
  const fetchImpl: FetchLike = async (url) => {
    requests.push(url)
    if (url.endsWith('/billing/preflight')) {
      return { ok: true, status: 200, json: async () => PREFLIGHT_FIXTURE }
    }
    if (url.endsWith('/wallet/balance')) {
      return { ok: true, status: 200, json: async () => WALLET_FIXTURE }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }
  const config = await makeTempConfig({
    profiles: { prod: { controlKey: SECRET, workspaceId: 'ws-config', apiUrl: 'https://ignored.example' } }
  })
  try {
    const snapshot = await client.fetchQuotaSnapshot({
      configPath: config.path,
      apiBaseUrl: 'http://127.0.0.1:1/',
      fetchImpl,
      now: () => 7
    })
    assert.equal(snapshot.workspaceId, 'ws-config')
    assert.deepEqual(requests, [
      'http://127.0.0.1:1/api/v1/workspaces/ws-config/billing/preflight',
      'http://127.0.0.1:1/api/v1/workspaces/ws-config/wallet/balance'
    ])
  } finally {
    await cleanupDir(config.dir)
  }
})

test('maps missing config, missing key, HTTP errors, 429 retry-after, network and invalid JSON safely', async () => {
  const missing = await makeTempConfig({ profiles: { prod: { controlKey: SECRET, workspaceId: 'ws-x' } } })
  await rm(missing.path)
  try {
    await assert.rejects(
      () => client.fetchQuotaSnapshot({ configPath: missing.path, apiBaseUrl: 'http://127.0.0.1:1' }),
      (error: unknown) => {
        assert.ok(error instanceof QuotaError)
        assert.equal(error.code, 'missing_config')
        assert.ok(!error.message.includes(SECRET))
        return true
      }
    )
  } finally {
    await cleanupDir(missing.dir)
  }

  const noKey = await makeTempConfig({ profiles: { prod: { workspaceId: 'ws-x' } } })
  try {
    await assert.rejects(
      () => client.fetchQuotaSnapshot({ configPath: noKey.path, apiBaseUrl: 'http://127.0.0.1:1' }),
      (error: unknown) => {
        assert.ok(error instanceof QuotaError)
        assert.equal(error.code, 'missing_key')
        return true
      }
    )
  } finally {
    await cleanupDir(noKey.dir)
  }

  const invalidJson = await makeTempConfig({ profiles: { prod: { controlKey: SECRET, workspaceId: 'ws-x' } } })
  await writeFile(invalidJson.path, '{not json')
  try {
    await assert.rejects(
      () => client.fetchQuotaSnapshot({ configPath: invalidJson.path, apiBaseUrl: 'http://127.0.0.1:1' }),
      (error: unknown) => {
        assert.ok(error instanceof QuotaError)
        assert.equal(error.code, 'invalid_config')
        assert.ok(!error.message.includes('{not json'))
        return true
      }
    )
  } finally {
    await cleanupDir(invalidJson.dir)
  }

  const validConfig = await makeTempConfig({ profiles: { prod: { controlKey: SECRET, workspaceId: 'ws-x' } } })
  try {
    const statusError = (status: number, headers?: { get(name: string): string | null }): FetchLike => async () => ({
      ok: false,
      status,
      headers,
      json: async () => ({})
    })
    const cases: { status: number; code: string; headers?: { get(name: string): string | null } }[] = [
      { status: 401, code: 'unauthorized' },
      { status: 402, code: 'payment_required' },
      { status: 403, code: 'forbidden' },
      { status: 404, code: 'not_found' },
      { status: 500, code: 'http_error' },
      { status: 429, code: 'rate_limited', headers: { get: (name: string) => (name.toLowerCase() === 'retry-after' ? '7' : null) } }
    ]
    for (const testCase of cases) {
      await assert.rejects(
        () =>
          client.fetchQuotaSnapshot({
            configPath: validConfig.path,
            apiBaseUrl: 'https://api.example',
            fetchImpl: statusError(testCase.status, testCase.headers)
          }),
        (error: unknown) => {
          assert.ok(error instanceof QuotaError)
          assert.equal(error.code, testCase.code)
          assert.equal(error.status, testCase.status)
          if (testCase.status === 429) assert.equal(error.retryAfterMs, 7000)
          assert.ok(!error.message.includes(SECRET))
          return true
        }
      )
    }

    await assert.rejects(
      () =>
        client.fetchQuotaSnapshot({
          configPath: validConfig.path,
          apiBaseUrl: 'https://api.example',
          fetchImpl: async () => {
            throw new Error(`socket failed for ${SECRET}`)
          }
        }),
      (error: unknown) => {
        assert.ok(error instanceof QuotaError)
        assert.equal(error.code, 'network_error')
        assert.ok(!error.message.includes(SECRET))
        return true
      }
    )

    await assert.rejects(
      () =>
        client.fetchQuotaSnapshot({
          configPath: validConfig.path,
          apiBaseUrl: 'https://api.example',
          fetchImpl: async () => ({ ok: true, status: 200, json: async () => JSON.parse('{bad') })
        }),
      (error: unknown) => {
        assert.ok(error instanceof QuotaError)
        assert.equal(error.code, 'invalid_response')
        return true
      }
    )

    await assert.rejects(
      () => client.fetchQuotaSnapshot({ configPath: validConfig.path, apiBaseUrl: 'ftp://api.example' }),
      (error: unknown) => {
        assert.ok(error instanceof QuotaError)
        assert.equal(error.code, 'invalid_config')
        return true
      }
    )
  } finally {
    await cleanupDir(validConfig.dir)
  }
})
