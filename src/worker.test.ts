import { assert, mockHost, mountWorker, test, type MockHost } from 'orca/testing'
import type { JsonValue } from 'orca'
import type { OrcaWorkerApi } from 'orca/worker'
import { createServer, type ServerResponse } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as main from './worker'
import { QuotaError, STORAGE_SNAPSHOT_KEY, type QuotaSnapshot, type QuotaState } from './quota'

const SECRET = 'od_test_worker_key_9c4e1a'

const HEALTHY_PREFLIGHT = {
  schemaVersion: 1,
  workspaceId: 'ws-remote',
  generatedAt: '2026-12-15T06:38:11.549Z',
  balanceUsd: '1.0000',
  codingPlan: {
    tier: 'go',
    eligible: true,
    windows: [
      {
        policyId: '5h',
        durationSeconds: 18000,
        usedCredits: '5000',
        limitCredits: '50000',
        remainingCredits: '45000',
        windowStart: '2026-12-15T04:27:27.000Z',
        resetsAt: '2026-12-15T09:27:27.000Z'
      },
      {
        policyId: '7d',
        durationSeconds: 604800,
        usedCredits: '3000',
        limitCredits: '150000',
        remainingCredits: '147000',
        windowStart: '2026-12-14T13:27:27.000Z',
        resetsAt: '2026-12-21T13:27:27.000Z'
      }
    ]
  },
  modelCovered: true,
  funding: 'coding_plan'
}

const HEALTHY_WALLET = {
  balanceUsd: '1.0000',
  expiresAt: '2027-01-14T13:27:27.000Z',
  updatedAt: '2026-12-14T13:28:34.176Z',
  workspaceId: 'ws-remote'
}

const CACHED_SNAPSHOT: QuotaSnapshot = {
  workspaceId: 'ws-cached',
  planTier: 'go',
  planEligible: true,
  funding: 'coding_plan',
  modelCovered: true,
  fiveHour: {
    key: 'fiveHour',
    durationSeconds: 18000,
    usedCredits: 25000,
    limitCredits: 50000,
    remainingCredits: 25000,
    remainingPercent: 50,
    usedPercent: 50,
    resetsAt: 1_800_000_000_000,
    windowStart: 1_799_982_000_000
  },
  sevenDay: {
    key: 'sevenDay',
    durationSeconds: 604800,
    usedCredits: 75000,
    limitCredits: 150000,
    remainingCredits: 75000,
    remainingPercent: 50,
    usedPercent: 50,
    resetsAt: 1_800_500_000_000,
    windowStart: 1_799_900_000_000
  },
  wallet: { balanceUsd: 1, expiresAt: 1_801_000_000_000, updatedAt: 1_799_900_000_000 },
  minRemainingPercent: 50,
  tone: 'default',
  fetchedAt: 1_799_900_000_000,
  generatedAt: 1_799_900_000_000
}

const CACHED_SNAPSHOT_JSON = CACHED_SNAPSHOT as unknown as JsonValue

const CORRUPTED_CACHED_SNAPSHOT = {
  ...CACHED_SNAPSHOT,
  fiveHour: { ...CACHED_SNAPSHOT.fiveHour!, limitCredits: 'broken' }
} as unknown as JsonValue

const STALE_PREFLIGHT = {
  ...HEALTHY_PREFLIGHT,
  workspaceId: 'ws-a',
  codingPlan: {
    ...HEALTHY_PREFLIGHT.codingPlan,
    windows: [
      { ...HEALTHY_PREFLIGHT.codingPlan.windows[0], usedCredits: '45000', remainingCredits: '5000' },
      { ...HEALTHY_PREFLIGHT.codingPlan.windows[1], usedCredits: '80000', remainingCredits: '70000' }
    ]
  }
}

function fieldOf(value: unknown, key: string): unknown {
  if (typeof value === 'object' && value !== null && Object.prototype.hasOwnProperty.call(value, key)) {
    return Object.getOwnPropertyDescriptor(value, key)?.value
  }
  return undefined
}

function lastStatusUpdate(host: MockHost): unknown {
  const calls = host.callsOf('statusBar.update')
  const last = calls[calls.length - 1]
  return fieldOf(last, 'params') ?? last
}

async function startServer(handler: (url: string, response: ServerResponse) => void) {
  const requests: { url: string; auth: string | undefined }[] = []
  const server = createServer((request, response) => {
    const url = request.url ?? ''
    const auth = request.headers.authorization
    requests.push({ url, auth: typeof auth === 'string' ? auth : undefined })
    response.setHeader('content-type', 'application/json')
    handler(url, response)
  })
  const listening = Promise.withResolvers<void>()
  server.listen(0, '127.0.0.1', () => listening.resolve())
  await listening.promise
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => {
      const closed = Promise.withResolvers<void>()
      server.close(() => closed.resolve())
      return closed.promise
    }
  }
}

async function withTempConfig(contents: unknown): Promise<{ dir: string; path: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'orca-opendesign-quota-worker-'))
  const path = join(dir, 'config.json')
  await writeFile(path, JSON.stringify(contents))
  return { dir, path }
}

function healthyHandler(url: string, response: ServerResponse): void {
  if (url.endsWith('/billing/preflight')) {
    response.end(JSON.stringify(HEALTHY_PREFLIGHT))
    return
  }
  if (url.endsWith('/wallet/balance')) {
    response.end(JSON.stringify(HEALTHY_WALLET))
    return
  }
  response.statusCode = 404
  response.end(JSON.stringify({ error: 'not found' }))
}

async function waitFor<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  const timeout = Promise.withResolvers<'timeout'>()
  const handle = setTimeout(() => timeout.resolve('timeout'), ms)
  try {
    const result = await Promise.race([
      promise.then((value) => ({ timedOut: false as const, value })),
      timeout.promise.then(() => ({ timedOut: true as const }))
    ])
    if (result.timedOut) throw new Error(message)
    return result.value
  } finally {
    clearTimeout(handle)
  }
}

interface FakeWorkerPost {
  event: string
  payload?: unknown
}

interface FakePanelContext {
  panel: { id: string; surface: 'panel'; contributionId: string }
  signal: AbortSignal
}

type FakePanelHandler = (input: unknown, context: FakePanelContext) => unknown

interface FakeWorkerHandle {
  orca: OrcaWorkerApi
  settings: Record<string, JsonValue>
  storage: Record<string, JsonValue>
  posts: FakeWorkerPost[]
  statusUpdates: unknown[]
  logs: string[]
  emitSettingChange(key: string): void
  onPost(listener: (post: FakeWorkerPost) => void): () => void
  request(name: 'quota.get' | 'quota.refresh'): Promise<QuotaState>
  runCommand(commandId: string): Promise<unknown>
}

function createFakeWorker(
  initialSettings: Record<string, JsonValue>,
  initialStorage: Record<string, JsonValue> = {}
): FakeWorkerHandle {
  const settings: Record<string, JsonValue> = { pollIntervalSeconds: 3600, ...initialSettings }
  const storage: Record<string, JsonValue> = { ...initialStorage }
  const settingListeners: ((change: { key: string }) => void)[] = []
  const panelHandlers = new Map<string, FakePanelHandler>()
  const postListeners: ((post: FakeWorkerPost) => void)[] = []
  const posts: FakeWorkerPost[] = []
  const statusUpdates: unknown[] = []
  const logs: string[] = []
  const commandHandlers = new Map<string, (args: unknown, context: { signal: AbortSignal }) => unknown>()
  const orca = {
    api: { major: 1, minor: 10 },
    commands: {
      register(commandId: string, handler: (args: unknown, context: { signal: AbortSignal }) => unknown) {
        commandHandlers.set(commandId, handler)
        return {
          dispose() {
            commandHandlers.delete(commandId)
          }
        }
      }
    },
    events: { on: () => ({ dispose() {} }) },
    hooks: { on: () => ({ dispose() {} }) },
    host: {
      call: async (method: string, params: unknown) => {
        if (method === 'statusBar.update') statusUpdates.push(params)
        return { ok: true }
      },
      has: () => true
    },
    panels: {
      handle(name: string, handler: FakePanelHandler) {
        panelHandlers.set(name, handler)
        return {
          dispose() {
            panelHandlers.delete(name)
          }
        }
      },
      post(event: string, payload?: unknown) {
        const post = { event, payload }
        posts.push(post)
        for (const listener of [...postListeners]) listener(post)
      }
    },
    storage: {
      get: async (key: string) => storage[key] ?? null,
      set: async (key: string, value: JsonValue) => {
        storage[key] = value
      },
      delete: async (key: string) => {
        delete storage[key]
      },
      keys: async () => Object.keys(storage),
      onDidChange: () => ({ dispose() {} })
    },
    settings: {
      get: async (key?: string) => (key === undefined ? { ...settings } : settings[key]),
      set: async (key: string, value: JsonValue) => {
        settings[key] = value
      },
      onDidChange(listener: (change: { key: string }) => void) {
        settingListeners.push(listener)
        return {
          dispose() {
            const index = settingListeners.indexOf(listener)
            if (index >= 0) settingListeners.splice(index, 1)
          }
        }
      }
    },
    secrets: {
      get: async () => null,
      set: async () => {},
      delete: async () => {}
    },
    grantedCapabilities: ['settings:own', 'storage:own'],
    log(message: string) {
      logs.push(message)
    }
  } as unknown as OrcaWorkerApi
  return {
    orca,
    settings,
    storage,
    posts,
    statusUpdates,
    logs,
    emitSettingChange(key: string) {
      for (const listener of [...settingListeners]) listener({ key })
    },
    onPost(listener: (post: FakeWorkerPost) => void) {
      postListeners.push(listener)
      return () => {
        const index = postListeners.indexOf(listener)
        if (index >= 0) postListeners.splice(index, 1)
      }
    },
    async request(name: 'quota.get' | 'quota.refresh') {
      const handler = panelHandlers.get(name)
      if (!handler) throw new QuotaError('unknown_method', `No panel handler: ${name}`)
      const result = await handler(undefined, {
        panel: { id: 'test-panel', surface: 'panel', contributionId: 'opendesign-quota' },
        signal: new AbortController().signal
      })
      const state: QuotaState = result as QuotaState
      return state
    },
    async runCommand(commandId: string) {
      const handler = commandHandlers.get(commandId)
      if (!handler) throw new QuotaError('unknown_method', `No command handler: ${commandId}`)
      return handler(undefined, { signal: new AbortController().signal })
    }
  }
}

test('refreshes from loopback API, updates status bar, caches non-secret snapshot and supports commands', async () => {
  const server = await startServer((url, response) => {
    if (url === '/api/v1/workspaces') {
      response.end(JSON.stringify({ items: [{ workspaceId: 'ws-remote', isDefault: true, lifecycleState: 'active' }] }))
      return
    }
    if (url === '/api/v1/workspaces/ws-remote/billing/preflight') {
      response.end(JSON.stringify(HEALTHY_PREFLIGHT))
      return
    }
    if (url === '/api/v1/workspaces/ws-remote/wallet/balance') {
      response.end(JSON.stringify(HEALTHY_WALLET))
      return
    }
    response.statusCode = 404
    response.end(JSON.stringify({ error: 'not found' }))
  })
  const config = await withTempConfig({ profiles: { prod: { controlKey: SECRET } } })
  try {
    const host = mockHost({
      settings: { configPath: config.path, apiBaseUrl: server.url, pollIntervalSeconds: 3600 }
    })
    const worker = await mountWorker(main, { host })

    const state = await worker.request('quota.refresh')
    assert.equal(state.error, null)
    assert.ok(state.snapshot)
    assert.equal(state.snapshot.workspaceId, 'ws-remote')
    assert.equal(state.snapshot.fiveHour?.remainingPercent, 90)
    assert.equal(state.snapshot.sevenDay?.remainingPercent, 98)
    assert.equal(state.snapshot.tone, 'default')
    assert.equal(state.updatedAt, state.snapshot.fetchedAt)
    assert.equal(state.refreshing, false)

    assert.deepEqual(
      server.requests.map((entry) => entry.url),
      [
        '/api/v1/workspaces',
        '/api/v1/workspaces/ws-remote/billing/preflight',
        '/api/v1/workspaces/ws-remote/wallet/balance'
      ]
    )
    assert.ok(server.requests.every((entry) => entry.auth === `Bearer ${SECRET}`))

    let update = lastStatusUpdate(host)
    assert.equal(fieldOf(update, 'id'), 'quota')
    assert.equal(fieldOf(update, 'text'), 'OD 2%')
    assert.equal(fieldOf(update, 'tone'), 'neutral')
    assert.ok(!/[\r\n]/.test(String(fieldOf(update, 'tooltip'))))
    assert.ok(String(fieldOf(update, 'tooltip')).length <= 256)
    assert.equal(fieldOf(update, 'tooltip'), '7d 2% · 5h 10% · $1.00')
    assert.ok(!String(fieldOf(update, 'tooltip')).includes(SECRET))

    const stored = host.data().storage[STORAGE_SNAPSHOT_KEY]
    assert.ok(stored)
    assert.ok(!JSON.stringify(host.data().storage).includes(SECRET))
    assert.ok(!JSON.stringify(host.data().settings).includes(SECRET))
    assert.ok(!worker.logs.join('\n').includes(SECRET))

    const commandResult = await worker.command('refresh')
    assert.equal(commandResult, 'OpenDesign Quota refreshed.')
    update = lastStatusUpdate(host)
    assert.equal(fieldOf(update, 'text'), 'OD 2%')

    assert.deepEqual(worker.refusals, [])
    assert.deepEqual(host.refusals, [])
    await worker.deactivate()
  } finally {
    await server.close()
    await rm(config.dir, { recursive: true, force: true })
  }
})

test('openPanel command opens panel without spamming API when snapshot is fresh, and refreshes when stale', async () => {
  const server = await startServer(healthyHandler)
  const config = await withTempConfig({
    profiles: { prod: { controlKey: SECRET, workspaceId: 'ws-open', apiUrl: server.url } }
  })
  try {
    let openCalls = 0
    let openerResult = true
    let clock = 1_800_000_000_000
    const fake = createFakeWorker({ configPath: config.path, pollIntervalSeconds: 300 })
    const initialBroadcast = Promise.withResolvers<void>()
    fake.onPost((post) => {
      if (post.event === 'quota.changed') initialBroadcast.resolve()
    })
    const stop = main.startWorker(
      fake.orca,
      undefined,
      async () => {
        openCalls += 1
        return openerResult
      },
      () => clock
    )
    try {
      await waitFor(initialBroadcast.promise, 2000, 'initial refresh did not finish')
      const countAfterStartup = server.requests.length
      assert.ok(countAfterStartup >= 2)

      clock += 30_000
      const openedMessage = await fake.runCommand('openPanel')
      assert.equal(openCalls, 1)
      assert.equal(openedMessage, 'OpenDesign Quota panel opened.')
      assert.equal(server.requests.length, countAfterStartup)

      openerResult = false
      clock += 30_000
      const fallbackMessage = await fake.runCommand('openPanel')
      assert.equal(openCalls, 2)
      assert.equal(fallbackMessage, 'Open the OpenDesign Quota panel from the right sidebar.')
      assert.equal(server.requests.length, countAfterStartup)

      openerResult = true
      clock += 300_000
      const staleMessage = await fake.runCommand('openPanel')
      assert.equal(openCalls, 3)
      assert.equal(staleMessage, 'OpenDesign Quota panel opened and refreshed.')
      assert.ok(server.requests.length > countAfterStartup)
    } finally {
      stop()
    }
  } finally {
    await server.close()
    await rm(config.dir, { recursive: true, force: true })
  }
})

test('startup skips immediate API call when cached snapshot is fresh and schedules remaining poll time', async () => {
  const server = await startServer(healthyHandler)
  const config = await withTempConfig({
    profiles: { prod: { controlKey: SECRET, workspaceId: 'ws-startup-fresh', apiUrl: server.url } }
  })
  const clock = 1_800_000_120_000
  const freshCached: QuotaSnapshot = {
    ...CACHED_SNAPSHOT,
    fetchedAt: clock - 120_000
  }
  const scheduled: { callback: () => void; ms: number; cleared: boolean }[] = []
  const pollScheduled = Promise.withResolvers<number>()
  const timer = {
    set(callback: () => void, ms: number) {
      const entry = { callback, ms, cleared: false }
      scheduled.push(entry)
      pollScheduled.resolve(ms)
      return entry
    },
    clear(handle: unknown) {
      for (const entry of scheduled) {
        if (entry === handle) entry.cleared = true
      }
    }
  }
  const fake = createFakeWorker(
    { configPath: config.path, pollIntervalSeconds: 300 },
    { [STORAGE_SNAPSHOT_KEY]: freshCached as unknown as JsonValue }
  )
  const stop = main.startWorker(fake.orca, timer, undefined, () => clock)
  try {
    const firstDelay = await waitFor(pollScheduled.promise, 2000, 'startup did not schedule remaining poll delay')
    assert.equal(firstDelay, 180_000)
    assert.equal(server.requests.length, 0)
    const state = await fake.request('quota.get')
    assert.equal(state.snapshot?.workspaceId, 'ws-cached')
    assert.equal(state.updatedAt, freshCached.fetchedAt)
    assert.equal(state.error, null)
  } finally {
    stop()
    await server.close()
    await rm(config.dir, { recursive: true, force: true })
  }
})

test('manual refresh enforces cooldown and allows refresh again after cooldown elapses', async () => {
  const server = await startServer(healthyHandler)
  const config = await withTempConfig({
    profiles: { prod: { controlKey: SECRET, workspaceId: 'ws-cooldown', apiUrl: server.url } }
  })
  let clock = 1_800_000_000_000
  const fake = createFakeWorker({ configPath: config.path, pollIntervalSeconds: 300 })
  const initialBroadcast = Promise.withResolvers<void>()
  fake.onPost((post) => {
    if (post.event === 'quota.changed') initialBroadcast.resolve()
  })
  const stop = main.startWorker(fake.orca, undefined, undefined, () => clock)
  try {
    await waitFor(initialBroadcast.promise, 2000, 'initial refresh did not complete')
    const countAfterStartup = server.requests.length
    assert.ok(countAfterStartup >= 2)

    clock += 5_000
    const cooledPanelState = await fake.request('quota.refresh')
    assert.equal(cooledPanelState.error, null)
    assert.equal(server.requests.length, countAfterStartup)

    clock += 5_000
    const cooledCmdResult = await fake.runCommand('refresh')
    assert.equal(cooledCmdResult, 'OpenDesign Quota refreshed.')
    assert.equal(server.requests.length, countAfterStartup)

    clock += 6_000
    const freshState = await fake.request('quota.refresh')
    assert.equal(freshState.error, null)
    assert.ok(server.requests.length > countAfterStartup)
  } finally {
    stop()
    await server.close()
    await rm(config.dir, { recursive: true, force: true })
  }
})

test('resolveOrcaCliPath prefers bundled resources/bin CLI next to Electron execPath', () => {
  const winCli = 'C:\\Users\\alice\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe'
  assert.equal(
    main.resolveOrcaCliPath({
      platform: 'win32',
      execPath: 'C:\\Users\\alice\\AppData\\Local\\Programs\\orca\\Orca.exe',
      fileExists: (candidate) => candidate.replace(/\\/g, '/').endsWith('/resources/bin/orca.exe')
    }).replace(/\\/g, '/'),
    winCli.replace(/\\/g, '/')
  )

  assert.equal(
    main.resolveOrcaCliPath({
      platform: 'win32',
      execPath: 'C:\\Users\\alice\\AppData\\Local\\Programs\\orca\\Orca.exe',
      fileExists: () => false
    }),
    'orca.exe'
  )

  assert.equal(
    main.resolveOrcaCliPath({
      platform: 'darwin',
      execPath: '/Applications/Orca.app/Contents/MacOS/Orca',
      fileExists: (candidate) => candidate.replace(/\\/g, '/').endsWith('/Resources/bin/orca')
    }).replace(/\\/g, '/'),
    '/Applications/Orca.app/Contents/Resources/bin/orca'
  )

  assert.equal(
    main.resolveOrcaCliPath({
      platform: 'linux',
      execPath: '/opt/orca/orca',
      fileExists: () => false
    }),
    'orca'
  )
})

test('childEnvWithoutRunAsNode strips ELECTRON_RUN_AS_NODE while preserving other vars', () => {
  const sanitized = main.childEnvWithoutRunAsNode({
    PATH: '/usr/bin',
    ELECTRON_RUN_AS_NODE: '1',
    ORCA_USER_DATA_PATH: '/tmp/orca'
  })
  assert.equal('ELECTRON_RUN_AS_NODE' in sanitized, false)
  assert.equal(sanitized.PATH, '/usr/bin')
  assert.equal(sanitized.ORCA_USER_DATA_PATH, '/tmp/orca')
})

test('surfaces 401 as a sanitized error, keeps cached snapshot and marks status bar danger', async () => {
  const server = await startServer((_url, response) => {
    response.statusCode = 401
    response.end(JSON.stringify({ error: 'unauthorized', echo: SECRET }))
  })
  const config = await withTempConfig({ profiles: { prod: { controlKey: SECRET, workspaceId: 'ws-err' } } })
  try {
    const host = mockHost({
      storage: { [STORAGE_SNAPSHOT_KEY]: CACHED_SNAPSHOT_JSON },
      settings: { configPath: config.path, apiBaseUrl: server.url, pollIntervalSeconds: 3600 }
    })
    const worker = await mountWorker(main, { host })
    const state = await worker.request('quota.refresh')

    assert.equal(state.error?.code, 'unauthorized')
    assert.equal(state.error?.status, 401)
    assert.ok(state.error && !state.error.message.includes(SECRET))
    assert.equal(state.snapshot?.workspaceId, 'ws-cached')
    assert.equal(state.updatedAt, CACHED_SNAPSHOT.fetchedAt)
    assert.equal(state.refreshing, false)

    const update = lastStatusUpdate(host)
    assert.equal(fieldOf(update, 'tone'), 'danger')
    assert.equal(fieldOf(update, 'text'), 'OD 50%!')
    assert.match(String(fieldOf(update, 'tooltip')), /HTTP 401/)
    assert.ok(!String(fieldOf(update, 'tooltip')).includes(SECRET))

    assert.deepEqual(host.data().storage[STORAGE_SNAPSHOT_KEY], CACHED_SNAPSHOT)
    assert.ok(!JSON.stringify(host.data().storage).includes(SECRET))
    assert.ok(!worker.logs.join('\n').includes(SECRET))
    assert.deepEqual(worker.refusals, [])
    assert.deepEqual(host.refusals, [])
    await worker.deactivate()
  } finally {
    await server.close()
    await rm(config.dir, { recursive: true, force: true })
  }
})

test('reports missing config without making network calls', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-opendesign-quota-missing-'))
  const missingPath = join(dir, 'does-not-exist.json')
  try {
    const host = mockHost({
      settings: { configPath: missingPath, apiBaseUrl: 'http://127.0.0.1:1', pollIntervalSeconds: 3600 }
    })
    const worker = await mountWorker(main, { host })
    const state = await worker.request('quota.refresh')
    assert.equal(state.error?.code, 'missing_config')
    assert.match(state.error?.message ?? '', /config file not found/)
    assert.equal(state.snapshot, null)
    const update = lastStatusUpdate(host)
    assert.equal(fieldOf(update, 'tone'), 'danger')
    assert.equal(fieldOf(update, 'text'), 'OD !')
    assert.deepEqual(worker.refusals, [])
    assert.deepEqual(host.refusals, [])
    await worker.deactivate()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('prefers config apiUrl when apiBaseUrl setting is unset, empty or default, and honors explicit overrides', async () => {
  const serverA = await startServer(healthyHandler)
  const serverB = await startServer(healthyHandler)
  const config = await withTempConfig({
    profiles: { prod: { controlKey: SECRET, workspaceId: 'ws-config-url', apiUrl: serverA.url } }
  })
  try {
    const preflightCount = () => serverA.requests.filter((entry) => entry.url.endsWith('/billing/preflight')).length
    const settingValues: (string | undefined)[] = [undefined, '', 'https://amr-api.open-design.ai']
    for (const settingValue of settingValues) {
      const before = preflightCount()
      const settings: Record<string, JsonValue> = { configPath: config.path, pollIntervalSeconds: 3600 }
      if (settingValue !== undefined) settings.apiBaseUrl = settingValue
      const fake = createFakeWorker(settings)
      const broadcast = Promise.withResolvers<unknown>()
      fake.onPost((post) => {
        if (post.event === 'quota.changed') broadcast.resolve(post.payload)
      })
      const stop = main.startWorker(fake.orca)
      try {
        const payload = await waitFor(broadcast.promise, 2000, 'initial refresh did not broadcast')
        assert.equal(fieldOf(payload, 'error'), null)
        assert.equal(fieldOf(fieldOf(payload, 'snapshot'), 'workspaceId'), 'ws-config-url')
        assert.ok(preflightCount() > before)
      } finally {
        stop()
      }
    }
    assert.equal(serverB.requests.length, 0)

    const beforeOverride = serverA.requests.length
    const fake = createFakeWorker({ configPath: config.path, apiBaseUrl: serverB.url, pollIntervalSeconds: 3600 })
    const broadcast = Promise.withResolvers<unknown>()
    fake.onPost((post) => {
      if (post.event === 'quota.changed') broadcast.resolve(post.payload)
    })
    const stop = main.startWorker(fake.orca)
    try {
      const payload = await waitFor(broadcast.promise, 2000, 'override refresh did not broadcast')
      assert.equal(fieldOf(payload, 'error'), null)
      assert.equal(fieldOf(fieldOf(payload, 'snapshot'), 'workspaceId'), 'ws-config-url')
      assert.ok(serverB.requests.some((entry) => entry.url.endsWith('/billing/preflight')))
      assert.equal(serverA.requests.length, beforeOverride)
    } finally {
      stop()
    }
  } finally {
    await serverA.close()
    await serverB.close()
    await rm(config.dir, { recursive: true, force: true })
  }
})

test('broadcasts the initial snapshot after bootstrap without any panel request', async () => {
  const server = await startServer(healthyHandler)
  const config = await withTempConfig({
    profiles: { prod: { controlKey: SECRET, workspaceId: 'ws-initial', apiUrl: server.url } }
  })
  const fake = createFakeWorker({ configPath: config.path, pollIntervalSeconds: 3600 })
  const broadcast = Promise.withResolvers<unknown>()
  fake.onPost((post) => {
    if (post.event === 'quota.changed') broadcast.resolve(post.payload)
  })
  const stop = main.startWorker(fake.orca)
  try {
    const payload = await waitFor(broadcast.promise, 2000, 'initial quota.changed broadcast missing')
    assert.equal(fieldOf(payload, 'error'), null)
    assert.equal(fieldOf(fieldOf(payload, 'snapshot'), 'workspaceId'), 'ws-initial')
    assert.equal(fieldOf(fieldOf(payload, 'snapshot'), 'tone'), 'default')
  } finally {
    stop()
    await server.close()
    await rm(config.dir, { recursive: true, force: true })
  }
})

test('ignores corrupted cached snapshot entries in storage', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-opendesign-quota-corrupt-'))
  const missingPath = join(dir, 'missing.json')
  try {
    const host = mockHost({
      storage: { [STORAGE_SNAPSHOT_KEY]: CORRUPTED_CACHED_SNAPSHOT },
      settings: { configPath: missingPath, apiBaseUrl: 'http://127.0.0.1:1', pollIntervalSeconds: 3600 }
    })
    const worker = await mountWorker(main, { host })
    const state = await worker.request('quota.refresh')
    assert.equal(state.snapshot, null)
    assert.equal(state.error?.code, 'missing_config')
    assert.deepEqual(worker.refusals, [])
    assert.deepEqual(host.refusals, [])
    await worker.deactivate()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('applies exponential backoff on consecutive errors and honors larger 429 Retry-After', async () => {
  let preflightCount = 0
  let responseStatus = 500
  let retryAfterHeader: string | null = null
  const server = await startServer((url, response) => {
    if (url.endsWith('/billing/preflight')) {
      preflightCount += 1
      if (responseStatus === 200) {
        response.end(JSON.stringify(HEALTHY_PREFLIGHT))
        return
      }
    } else if (url.endsWith('/wallet/balance') && responseStatus === 200) {
      response.end(JSON.stringify(HEALTHY_WALLET))
      return
    }
    response.statusCode = responseStatus
    if (retryAfterHeader !== null) response.setHeader('retry-after', retryAfterHeader)
    response.end(JSON.stringify({ error: responseStatus === 429 ? 'rate limited' : 'server error' }))
  })
  const config = await withTempConfig({ profiles: { prod: { controlKey: SECRET, workspaceId: 'ws-429' } } })
  const scheduled: { callback: () => void; ms: number; cleared: boolean }[] = []
  const waitForDelay = (expectedMs: number) => {
    const deferred = Promise.withResolvers<number>()
    const check = () => {
      const found = scheduled.find((entry) => entry.ms === expectedMs && !entry.cleared)
      if (found) deferred.resolve(found.ms)
    }
    return { deferred, check }
  }
  const listeners: (() => void)[] = []
  const timer = {
    set(callback: () => void, ms: number) {
      const entry = { callback, ms, cleared: false }
      scheduled.push(entry)
      for (const listener of [...listeners]) listener()
      return entry
    },
    clear(handle: unknown) {
      for (const entry of scheduled) {
        if (entry === handle) entry.cleared = true
      }
    }
  }
  const fake = createFakeWorker({ configPath: config.path, apiBaseUrl: server.url, pollIntervalSeconds: 60 })
  const firstBackoff = waitForDelay(120_000)
  listeners.push(firstBackoff.check)
  const stop = main.startWorker(fake.orca, timer)
  try {
    // 1st error (500): 2x pollIntervalMs = 120_000
    const delay1 = await waitFor(firstBackoff.deferred.promise, 2000, '1st error did not schedule 2x backoff')
    assert.equal(delay1, 120_000)
    assert.equal(scheduled[0].ms, 60_000)
    assert.equal(scheduled[0].cleared, true)

    // 2nd error (500): 4x pollIntervalMs = 240_000
    const secondBackoff = waitForDelay(240_000)
    listeners.push(secondBackoff.check)
    scheduled[scheduled.length - 1].callback()
    const delay2 = await waitFor(secondBackoff.deferred.promise, 2000, '2nd error did not schedule 4x backoff')
    assert.equal(delay2, 240_000)
    assert.equal(preflightCount, 2)

    // 3rd error (429 with Retry-After: 900s > 8x=480s): honors Retry-After (900_000)
    responseStatus = 429
    retryAfterHeader = '900'
    const thirdBackoff = waitForDelay(900_000)
    listeners.push(thirdBackoff.check)
    scheduled[scheduled.length - 1].callback()
    const delay3 = await waitFor(thirdBackoff.deferred.promise, 2000, '429 Retry-After did not override smaller exp backoff')
    assert.equal(delay3, 900_000)
    assert.equal(preflightCount, 3)

    // 4th attempt succeeds: resets backoff back to base pollIntervalMs (60_000)
    responseStatus = 200
    retryAfterHeader = null
    const resetSchedule = Promise.withResolvers<number>()
    const countBeforeRecovery = scheduled.length
    listeners.push(() => {
      const latest = scheduled[scheduled.length - 1]
      if (scheduled.length > countBeforeRecovery && latest.ms === 60_000) resetSchedule.resolve(latest.ms)
    })
    scheduled[scheduled.length - 1].callback()
    const recoveredDelay = await waitFor(resetSchedule.promise, 2000, 'recovery did not reset poll interval')
    assert.equal(recoveredDelay, 60_000)
    assert.ok(!fake.logs.join('\n').includes(SECRET))
  } finally {
    stop()
    await server.close()
    await rm(config.dir, { recursive: true, force: true })
  }
})

test('aborts a stale in-flight refresh and reruns when configPath changes', async () => {
  const aRequested = Promise.withResolvers<void>()
  const aResponseEnded = Promise.withResolvers<void>()
  const releaseA = Promise.withResolvers<void>()
  let aPreflightCount = 0
  const serverA = await startServer((url, response) => {
    if (url.endsWith('/billing/preflight')) {
      aPreflightCount += 1
      if (aPreflightCount === 1) aRequested.resolve()
      void releaseA.promise.then(() => {
        try {
          response.end(JSON.stringify(STALE_PREFLIGHT))
        } catch {
        } finally {
          aResponseEnded.resolve()
        }
      })
      return
    }
    if (url.endsWith('/wallet/balance')) {
      response.end(JSON.stringify(HEALTHY_WALLET))
      return
    }
    response.statusCode = 404
    response.end(JSON.stringify({ error: 'not found' }))
  })
  const serverB = await startServer(healthyHandler)
  const configA = await withTempConfig({
    profiles: { prod: { controlKey: SECRET, workspaceId: 'ws-a', apiUrl: serverA.url } }
  })
  const configB = await withTempConfig({
    profiles: { prod: { controlKey: SECRET, workspaceId: 'ws-b', apiUrl: serverB.url } }
  })
  const fake = createFakeWorker({ configPath: configA.path, pollIntervalSeconds: 3600 })
  const appliedB = Promise.withResolvers<unknown>()
  fake.onPost((post) => {
    if (post.event !== 'quota.changed') return
    if (fieldOf(fieldOf(post.payload, 'snapshot'), 'workspaceId') === 'ws-b') appliedB.resolve(post.payload)
  })
  const stop = main.startWorker(fake.orca)
  try {
    await waitFor(aRequested.promise, 2000, 'initial config A refresh did not start')
    fake.settings.configPath = configB.path
    fake.emitSettingChange('configPath')
    const payloadB = await waitFor(appliedB.promise, 2000, 'settings change did not rerun refresh')
    assert.equal(fieldOf(payloadB, 'error'), null)
    assert.equal(fieldOf(fieldOf(payloadB, 'snapshot'), 'workspaceId'), 'ws-b')

    releaseA.resolve()
    await waitFor(aResponseEnded.promise, 1000, 'stale server A response did not settle')
    await Promise.resolve()
    await Promise.resolve()

    const finalState = await fake.request('quota.get')
    assert.equal(finalState.snapshot?.workspaceId, 'ws-b')
    assert.equal(finalState.snapshot?.fiveHour?.remainingPercent, 90)
    assert.equal(finalState.error, null)
    const broadcastWorkspaces = fake.posts
      .filter((post) => post.event === 'quota.changed')
      .map((post) => fieldOf(fieldOf(post.payload, 'snapshot'), 'workspaceId'))
    assert.ok(broadcastWorkspaces.includes('ws-b'))
    assert.ok(!broadcastWorkspaces.includes('ws-a'))
    const lastUpdate = fake.statusUpdates[fake.statusUpdates.length - 1]
    assert.equal(fieldOf(lastUpdate, 'text'), 'OD 2%')
    assert.equal(fieldOf(lastUpdate, 'tone'), 'neutral')
    assert.ok(!fake.logs.join('\n').includes(SECRET))
  } finally {
    releaseA.resolve()
    stop()
    await serverA.close()
    await serverB.close()
    await rm(configA.dir, { recursive: true, force: true })
    await rm(configB.dir, { recursive: true, force: true })
  }
})

test('poller ticks on interval, reschedules and cancels cleanly', async () => {
  const scheduled: { callback: () => void; ms: number; cleared: boolean }[] = []
  const timer = {
    set(callback: () => void, ms: number) {
      const entry = { callback, ms, cleared: false }
      scheduled.push(entry)
      return entry
    },
    clear(handle: unknown) {
      for (const entry of scheduled) {
        if (entry === handle) entry.cleared = true
      }
    }
  }
  let interval = 5000
  let ticks = 0
  const poller = main.createPoller(
    () => interval,
    () => {
      ticks += 1
    },
    timer
  )
  poller.schedule()
  assert.equal(scheduled.length, 1)
  assert.equal(scheduled[0].ms, 5000)
  assert.equal(scheduled[0].cleared, false)

  scheduled[0].callback()
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(ticks, 1)
  assert.equal(scheduled.length, 2)
  assert.equal(scheduled[0].cleared, false)
  assert.equal(scheduled[1].ms, 5000)

  interval = 7000
  poller.reschedule()
  assert.equal(scheduled[1].cleared, true)
  assert.equal(scheduled.length, 3)
  assert.equal(scheduled[2].ms, 7000)
  assert.equal(scheduled[2].cleared, false)

  poller.cancel()
  assert.equal(scheduled[2].cleared, true)
  scheduled[2].callback()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(ticks, 1)
  assert.equal(scheduled.length, 3)
})

test('wraps worker errors into panel-safe error info', () => {
  assert.deepEqual(main.toErrorInfo(new QuotaError('rate_limited', 'slow down', { status: 429, retryAfterMs: 1000 })), {
    code: 'rate_limited',
    message: 'slow down',
    status: 429,
    retryAfterMs: 1000
  })
  const unexpected = main.toErrorInfo(new Error(`boom ${SECRET}`))
  assert.equal(unexpected.code, 'unexpected_error')
  assert.ok(!unexpected.message.includes(SECRET))
})

test('logs sanitized host error details when statusBar.update fails', async () => {
  const server = await startServer(healthyHandler)
  const config = await withTempConfig({
    profiles: { prod: { controlKey: SECRET, workspaceId: 'ws-sb-err', apiUrl: server.url } }
  })
  const fake = createFakeWorker({ configPath: config.path, pollIntervalSeconds: 3600 })
  fake.orca.host.call = (async (method: string) => {
    if (method === 'statusBar.update') {
      throw Object.assign(new Error('tooltip: Too big: expected string to have <=256 characters\n\u0007extra'), {
        code: 'invalid_params'
      })
    }
    return { ok: true }
  }) as OrcaWorkerApi['host']['call']
  const broadcast = Promise.withResolvers<unknown>()
  fake.onPost((post) => {
    if (post.event === 'quota.changed') broadcast.resolve(post.payload)
  })
  const stop = main.startWorker(fake.orca)
  try {
    await waitFor(broadcast.promise, 2000, 'refresh did not settle after statusBar.update failure')
    const sbLog = fake.logs.find((line) => line.includes('status bar update failed'))
    assert.ok(sbLog)
    assert.match(sbLog, /invalid_params: tooltip: Too big: expected string to have <=256 characters extra/)
    assert.ok(!/[\r\n\u0007]/.test(sbLog))
    assert.ok(!sbLog.includes(SECRET))
  } finally {
    stop()
    await server.close()
    await rm(config.dir, { recursive: true, force: true })
  }
})
