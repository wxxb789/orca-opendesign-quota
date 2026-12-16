import { afterEach, assert, hostError, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import { computeTone, type QuotaSnapshot, type QuotaState, type QuotaWindow } from './quota'

let view: TestPanel | undefined

afterEach(async () => {
  await view?.unmount()
  view = undefined
})

const now = Date.now()
const hour = 3_600_000
const day = 86_400_000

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

function makeSnapshot(usedFive: number, usedSeven: number, balanceUsd: number): QuotaSnapshot {
  const fiveHour = makeWindow('fiveHour', usedFive, 50000)
  const sevenDay = makeWindow('sevenDay', usedSeven, 150000)
  const minRemainingPercent = Math.min(fiveHour.remainingPercent, sevenDay.remainingPercent)
  return {
    workspaceId: 'ws-panel',
    planTier: 'go',
    planEligible: true,
    funding: 'coding_plan',
    modelCovered: true,
    fiveHour,
    sevenDay,
    wallet: { balanceUsd, expiresAt: now + 30 * day, updatedAt: now - 60_000 },
    minRemainingPercent,
    tone: computeTone(minRemainingPercent),
    fetchedAt: now - 60_000,
    generatedAt: now - 60_000
  }
}

function makeState(snapshot: QuotaSnapshot | null, error: QuotaState['error'] = null): QuotaState {
  return {
    snapshot,
    error,
    updatedAt: snapshot ? snapshot.fetchedAt : null,
    lastAttemptAt: now - 30_000,
    refreshing: false
  }
}

test('renders healthy quota windows, wallet, timestamps and refresh control', async () => {
  const state = makeState(makeSnapshot(5000, 15000, 1))
  const host = mockHost({ requests: { 'quota.get': state } })
  view = await mount(panel, { host })

  assert.ok(view.find({ text: 'OpenDesign Quota' }))
  assert.ok(view.find({ text: /10% weekly used/ }))
  assert.ok(view.find({ text: /10% used · 90% remaining/ }))
  assert.ok(view.find({ text: /5,000 \/ 50,000 credits used/ }))
  assert.ok(view.find({ text: /15,000 \/ 150,000 credits used/ }))
  assert.ok(view.find({ text: /\$1\.00/ }))
  assert.ok(view.find({ text: /Expires/ }))
  assert.ok(view.find({ text: /Updated/ }))
  assert.ok(view.find({ role: 'button', text: 'Refresh' }))
  assert.equal(view.findAll({ type: 'Progress' }).length, 2)
  assert.ok(view.findAll({ type: 'RelativeTime' }).length >= 4)
  assert.equal(view.findAll({ text: 'Healthy' }).length, 2)
  assert.equal(view.findAll({ text: 'Low' }).length, 0)
  assert.equal(view.findAll({ text: 'Critical' }).length, 0)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  assert.deepEqual(host.refusals, [])
})

test('shows warning state when remaining quota is low', async () => {
  const state = makeState(makeSnapshot(42500, 138000, 0.42))
  const host = mockHost({ requests: { 'quota.get': state } })
  view = await mount(panel, { host })

  assert.ok(view.find({ text: /92% weekly used/ }))
  assert.equal(view.findAll({ text: 'Low' }).length, 2)
  const badges = view.findAll({ type: 'Badge' })
  assert.ok(badges.some((badge) => badge.props.tone === 'warning'))
  assert.ok(badges.every((badge) => badge.props.tone !== 'danger'))
  const progress = view.findAll({ type: 'Progress' })
  assert.ok(progress.some((item) => item.props.value === 85))
  assert.ok(progress.some((item) => item.props.value === 92))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('refresh button requests quota.refresh and renders updated snapshot', async () => {
  const initial = makeState(makeSnapshot(5000, 15000, 1))
  const refreshed = makeState(makeSnapshot(42500, 138000, 0.42))
  let refreshCalls = 0
  const host = mockHost({
    requests: {
      'quota.get': initial,
      'quota.refresh': () => {
        refreshCalls += 1
        return refreshed
      }
    }
  })
  view = await mount(panel, { host })
  assert.ok(view.find({ text: /90% remaining/ }))

  await view.press({ role: 'button', text: 'Refresh' })
  assert.equal(refreshCalls, 1)
  assert.ok(view.find({ text: /15% remaining/ }))
  assert.ok(view.find({ text: /8% remaining/ }))
  assert.ok(view.find({ text: /\$0\.42/ }))
  assert.ok(host.callsOf('plugin.request').length >= 2)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('worker post updates the panel', async () => {
  const initial = makeState(makeSnapshot(5000, 15000, 1))
  const host = mockHost({ requests: { 'quota.get': initial } })
  view = await mount(panel, { host })
  assert.ok(view.find({ text: /90% remaining/ }))

  await view.post('quota.changed', makeState(makeSnapshot(49000, 149000, 0)))
  assert.ok(view.find({ text: /2% remaining/ }))
  assert.ok(view.find({ text: /\$0\.00/ }))
  assert.ok(view.findAll({ text: 'Critical' }).length >= 1)
})

test('shows error banner when no snapshot is available', async () => {
  const state = makeState(null, {
    code: 'missing_config',
    message: 'OpenDesign config file not found: C:/Users/example/.amr/config.json'
  })
  const host = mockHost({ requests: { 'quota.get': state } })
  view = await mount(panel, { host })

  assert.ok(view.find({ text: /Unable to load OpenDesign quota/ }))
  assert.ok(view.find({ text: /OpenDesign config file not found/ }))
  assert.ok(view.find({ text: /No cached quota is available yet/ }))
  assert.equal(view.findAll({ type: 'Progress' }).length, 0)
  const callouts = view.findAll({ type: 'Callout' })
  assert.equal(callouts.length, 1)
  assert.equal(callouts[0].props.tone, 'danger')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('shows error banner alongside cached snapshot values', async () => {
  const state = makeState(makeSnapshot(5000, 15000, 1), {
    code: 'unauthorized',
    message: 'OpenDesign rejected the controlKey (HTTP 401). Check the OpenDesign config file.',
    status: 401
  })
  const host = mockHost({ requests: { 'quota.get': state } })
  view = await mount(panel, { host })

  assert.ok(view.find({ text: /Refresh failed — showing cached values/ }))
  assert.ok(view.find({ text: /HTTP 401/ }))
  assert.ok(view.find({ text: /90% remaining/ }))
  assert.ok(view.find({ text: /\$1\.00/ }))
  const callouts = view.findAll({ type: 'Callout' })
  assert.equal(callouts.length, 1)
  assert.equal(callouts[0].props.tone, 'warning')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('refresh request failure surfaces an error banner without dropping cached values', async () => {
  const initial = makeState(makeSnapshot(5000, 15000, 1))
  const host = mockHost({
    requests: {
      'quota.get': initial,
      'quota.refresh': () => {
        throw hostError('action_failed', 'worker offline')
      }
    }
  })
  view = await mount(panel, { host })
  await view.press({ role: 'button', text: 'Refresh' })

  assert.ok(view.find({ text: /Refresh failed — showing cached values/ }))
  assert.ok(view.find({ text: /worker offline/ }))
  assert.ok(view.find({ text: /90% remaining/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})
