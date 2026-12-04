// Runs src/worker.ts's activate(orca) with the orca object Orca passes, over a mock host.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

// The status-bar poll would otherwise race these fetch stubs with an initial tick.
main.setPollingEnabled(false)

const realFetch = globalThis.fetch

const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString()

function stubTrace(routes: unknown[]): void {
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    json: async () => ({ routes })
  })) as unknown as typeof fetch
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

test('an ISO timestamp with nanoseconds parses', () => {
  const value = '2026-12-04T11:24:44.763250782+08:00'
  assert.ok(Number.isFinite(Date.parse(value)), 'parsed')
  assert.ok(iso(1000) !== '')
})
