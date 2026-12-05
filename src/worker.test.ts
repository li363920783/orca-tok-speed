// Runs src/worker.ts's activate(orca) with the orca object Orca passes, over a mock host.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

// The status-bar poll would otherwise race these fetch stubs with an initial tick.
main.setPollingEnabled(false)
// The click command would otherwise shell out to the Orca CLI.
main.setExternalCliEnabled(false)

const realFetch = globalThis.fetch

const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString()

function stubTrace(routes: unknown[]): void {
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    json: async () => ({ routes })
  })) as unknown as typeof fetch
}

const USAGE = {
  since: '2026-12-05T00:00:00+08:00',
  calls: 4910,
  input: 351_641_781,
  output: 5_584_102,
  cache_read: 441_661_695,
  cost: 90.2469,
  unpriced: 0,
  sessionCount: 80,
  models: [
    { provider: 'kodo2', model: 'deepseek-v4.1-flash-1017', calls: 4702, cost: 57.12 },
    { provider: 'kodo', model: 'glm-5.3', calls: 291, cost: 27.66 }
  ],
  agents: [
    { id: 'claude', calls: 4640 },
    { id: 'hermes', calls: 347 }
  ]
}

/** Answers trace, usage and statusline the way magpie does; keeps the URLs it was asked for. */
function stubGateway(usage: unknown, statusline: string, urls: string[]): void {
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input)
    urls.push(url)
    if (url.includes('/v1/magpie/usage')) return { ok: true, status: 200, json: async () => usage }
    if (url.includes('/v1/magpie/statusline')) return { ok: true, status: 200, text: async () => statusline }
    return { ok: true, status: 200, json: async () => ({ routes: [] }) }
  }) as unknown as typeof fetch
}

test('reads live speed from the gateway running token estimate', async () => {
  try {
    // First poll sees estTok 100 at t0; the second sees 400 twenty seconds later -> 15 tok/s.
    // Clocks are set by contentAt (byte-time), so fake timestamps work regardless of test speed.
    const t0 = Date.now() - 10_000
    const route = {
      id: 1,
      time: new Date(t0).toISOString(),
      session: 'sess-1',
      agent: 'claude',
      model: 'group/auto-glm-5-3',
      group: { name: 'GLM-5.3' },
      effort: 'high',
      provider: 'opencode-go',
      folder: 'demo/repo',
      done: false,
      contentAt: t0 + 4_000,
      estTok: 100
    }
    stubTrace([route])
    const host = mockHost({ settings: { gatewayUrl: 'http://gw.test' } })
    const worker = await mountWorker(main, { host })

    let view = await worker.request('toks.snapshot')
    assert.equal(view.ok, true)
    assert.equal(view.rows.length, 1)
    assert.equal(view.rows[0]?.model, 'GLM-5.3')
    // A single sample has no rate yet, though tokens are already arriving.
    assert.equal(view.rows[0]?.live, null)
    assert.equal(view.rows[0]?.phase, 'streaming')

    route.contentAt = t0 + 8_000
    route.estTok = 400
    view = await worker.request('toks.snapshot')
    assert.equal(view.rows[0]?.phase, 'streaming')
    assert.equal(view.rows[0]?.live, 75) // 300 tok over 4 s of byte-time
    assert.equal(view.totalLive, 75)
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a finished call reports its exact decode rate and no live one', async () => {
  try {
    const t0 = Date.now() - 30_000
    const route = {
      id: 2,
      time: new Date(t0).toISOString(),
      session: 'sess-2',
      model: 'group/auto-deepseek',
      group: { name: 'DeepSeek V4.1' },
      done: true,
      status: 200,
      ms: 6000,
      ttft: 1000,
      out: 900,
      folder: 'demo/repo',
      contentAt: t0 + 6000,
      estTok: 900
    }
    stubTrace([route])
    const host = mockHost({})
    const worker = await mountWorker(main, { host })

    const view = await worker.request('toks.snapshot')
    assert.equal(view.ok, true)
    assert.equal(view.activeCount, 0)
    assert.equal(view.rows[0]?.phase, 'done')
    assert.equal(view.rows[0]?.decode, 180) // 900 tok / 5 s
    assert.equal(view.rows[0]?.live, null)
    await worker.deactivate()
  } finally {
    globalThis.fetch = realFetch
  }
})

test('reports gateway_down when the gateway does not answer', async () => {
  try {
    globalThis.fetch = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    const host = mockHost({ settings: { gatewayUrl: 'http://gw.test' } })
    const worker = await mountWorker(main, { host })

    const view = await worker.request('toks.snapshot')
    assert.equal(view.ok, false)
    assert.equal(view.reason, 'gateway_down')
    assert.equal(view.gateway, 'http://gw.test')
    assert.deepEqual(view.rows, [])
    await worker.deactivate()
  } finally {
    globalThis.fetch = realFetch
  }
})

test('polls on its own and updates the status bar', async () => {
  try {
    const t0 = Date.now() - 10_000
    stubTrace([
      {
        id: 3,
        time: new Date(t0).toISOString(),
        model: 'group/auto-glm-5-3',
        group: { name: 'GLM-5.3' },
        done: false,
        contentAt: t0 + 5000,
        estTok: 500
      }
    ])
    const host = mockHost({})
    main.setPollingEnabled(true)
    const worker = await mountWorker(main, { host })
    await new Promise((resolve) => setTimeout(resolve, 50))

    const calls = host.callsOf('statusBar.update') as { id: string; text: string }[]
    assert.ok(calls.length > 0, 'status bar updated')
    assert.equal(calls[0]?.id, 'tok-speed')
    assert.ok(worker.posts.some((post) => post.event === 'toks.changed'), 'panel told')
    await worker.deactivate()
  } finally {
    main.setPollingEnabled(false)
    globalThis.fetch = realFetch
  }
})

test('today usage rides the snapshot, other periods are fetched on request, the command refreshes', async () => {
  try {
    const urls: string[] = []
    stubGateway(USAGE, 'opencode-go 5h 0% 7d 100% Month 50%', urls)
    const host = mockHost({ settings: { gatewayUrl: 'http://gw.test' } })
    const worker = await mountWorker(main, { host })

    const view = await worker.request('toks.snapshot')
    assert.equal(view.ok, true)
    assert.equal(view.usage?.calls, 4910)
    assert.equal(view.usage?.cost, 90.2469)
    assert.equal(view.usage?.models[0]?.name, 'kodo2/deepseek-v4.1-flash-1017')
    assert.equal(view.usage?.agents[0]?.name, 'claude')
    assert.equal(view.quota, 'opencode-go 5h 0% 7d 100% Month 50%')

    // A second poll inside the minute reuses the cached usage; a panel may ask for another period.
    const before = urls.filter((url) => url.includes('/usage')).length
    await worker.request('toks.snapshot')
    assert.equal(urls.filter((url) => url.includes('/usage')).length, before, 'cached')
    const week = await worker.request('toks.usage', { period: '7d' })
    assert.equal(week?.period, '7d')
    const bogus = await worker.request('toks.usage', { period: 'last-year' } as never)
    assert.equal(bogus?.period, 'today', 'an unknown period falls back to today')

    const answer = await worker.command('tok-speed.usage')
    assert.match(String(answer), /\$90\.25/)
    const calls = host.callsOf('statusBar.update') as { id: string; text: string; tooltip: string }[]
    assert.equal(calls.at(-1)?.id, 'tok-speed')
    assert.ok(calls.at(-1)?.text.includes('$90.25'), `status bar shows cost, got ${calls.at(-1)?.text}`)
    assert.ok(calls.at(-1)?.tooltip.includes('4910'), 'tooltip shows calls')
    assert.ok(worker.posts.some((post) => post.event === 'toks.changed'), 'panel told')
    // magpie answers an unknown period with its 30-day rollup, so every request names a known one.
    const periods = urls.filter((url) => url.includes('/usage')).map((url) => url.split('period=')[1])
    assert.deepEqual([...new Set(periods)].sort(), ['7d', 'today'])
    await worker.deactivate()
  } finally {
    globalThis.fetch = realFetch
  }
})

test('an ISO timestamp with nanoseconds parses', () => {
  const value = '2026-12-04T11:24:44.763250782+08:00'
  assert.ok(Number.isFinite(Date.parse(value)), 'parsed')
  assert.ok(iso(1000) !== '')
})
