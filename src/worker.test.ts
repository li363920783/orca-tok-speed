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

/** What one gateway answers; `down` fails its trace, `usageDown` only its usage. */
type Answers = { routes?: unknown[]; usage?: unknown; statusline?: string; down?: boolean; usageDown?: boolean }

/** Several gateways at once, each answering by its origin; keeps every URL it was asked for. */
function stubGateways(answers: Record<string, Answers>, urls: string[]): void {
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input)
    urls.push(url)
    const answer = answers[new URL(url).origin]
    if (answer?.down) throw new TypeError('fetch failed')
    if (url.includes('/v1/magpie/usage')) {
      if (answer?.usageDown) throw new Error('HTTP 500')
      return { ok: true, status: 200, json: async () => answer?.usage ?? {} }
    }
    if (url.includes('/v1/magpie/statusline')) {
      return { ok: true, status: 200, text: async () => answer?.statusline ?? '' }
    }
    return { ok: true, status: 200, json: async () => ({ routes: answer?.routes ?? [] }) }
  }) as unknown as typeof fetch
}

const USAGE_B = {
  since: '2026-12-04T00:00:00+08:00',
  calls: 1000,
  input: 10,
  output: 20,
  cache_read: 30,
  cost: 10,
  unpriced: 3,
  sessionCount: 7,
  models: [
    { provider: 'kodo2', model: 'deepseek-v4.1-flash-1017', calls: 300, cost: 5 },
    { provider: 'x', model: 'y', calls: 1, cost: 0.5 }
  ],
  agents: [
    { id: 'claude', calls: 60 },
    { id: 'bots/hermes', calls: 940 }
  ]
}

const near = (actual: number | null | undefined, expected: number): boolean =>
  typeof actual === 'number' && Math.abs(actual - expected) < 1e-6

test('the setting takes a list of gateways: commas, newlines, spaces, trailing slashes, repeats, at most eight', () => {
  const list = main.parseGateways('http://a.test:3425/, http://b.test:3425\nhttp://a.test:3425  http://c.test')
  assert.deepEqual(list, ['http://a.test:3425', 'http://b.test:3425', 'http://c.test'])
  assert.deepEqual(main.parseGateways(''), ['http://127.0.0.1:3425'])
  const many = Array.from({ length: 12 }, (_, i) => `http://g${i}.test`).join(',')
  assert.equal(main.parseGateways(many).length, 8)
})

test('two gateways: rows, rates and usage are merged, and each row says which gateway it came from', async () => {
  try {
    const t0 = Date.now() - 10_000
    // Both gateways hand out route id 1, so a sample key without the gateway would mix them up.
    const routeA = { id: 1, time: new Date(t0).toISOString(), group: { name: 'GLM-5.3' }, done: false, contentAt: t0 + 4000, estTok: 100 }
    const routeB = { id: 1, time: new Date(t0).toISOString(), group: { name: 'DeepSeek V4.1' }, done: false, contentAt: t0 + 4000, estTok: 100 }
    const doneA = { id: 2, time: new Date(t0 - 5000).toISOString(), group: { name: 'GLM-5.3' }, done: true, ms: 6000, ttft: 1000, out: 900 }
    const doneB = { id: 2, time: new Date(t0 - 9000).toISOString(), group: { name: 'DeepSeek V4.1' }, done: true, ms: 6000, ttft: 1000, out: 1000 }
    const urls: string[] = []
    stubGateways(
      {
        'http://a.test:3425': { routes: [routeA, doneA], usage: USAGE, statusline: 'qa' },
        'http://b.test:3425': { routes: [routeB, doneB], usage: USAGE_B, statusline: 'qb' }
      },
      urls
    )
    const host = mockHost({ settings: { gatewayUrl: 'http://a.test:3425/, http://b.test:3425\nhttp://a.test:3425' } })
    const worker = await mountWorker(main, { host })

    await worker.request('toks.snapshot') // first poll only takes samples
    routeA.contentAt = t0 + 8000
    routeA.estTok = 400 // 300 tok over 4 s -> 75 tok/s
    routeB.contentAt = t0 + 9000
    routeB.estTok = 700 // 600 tok over 5 s -> 120 tok/s
    const view = await worker.request('toks.snapshot')

    assert.equal(view.ok, true)
    assert.deepEqual(view.gateways, [
      { url: 'http://a.test:3425', ok: true },
      { url: 'http://b.test:3425', ok: true }
    ])
    assert.equal(view.activeCount, 2)
    assert.ok(near(view.totalLive, 195), `75 + 120, got ${view.totalLive}`)
    const live = view.rows.filter((row) => row.phase !== 'done')
    assert.deepEqual(live.map((row) => row.gateway), ['a.test:3425', 'b.test:3425'])
    assert.ok(near(live[0]?.live, 75) && near(live[1]?.live, 120), `rates kept apart, got ${live.map((row) => row.live)}`)
    const done = view.rows.filter((row) => row.phase === 'done')
    assert.deepEqual(done.map((row) => row.gateway), ['a.test:3425', 'b.test:3425'], 'newest finished first')
    assert.ok(near(done[0]?.decode, 180) && near(done[1]?.decode, 200))

    // Usage: every total added up, the earliest since, models and callers merged by name.
    const usage = view.usage
    assert.equal(usage?.calls, 5910)
    assert.equal(usage?.input, 351_641_791)
    assert.equal(usage?.output, 5_584_122)
    assert.equal(usage?.cacheRead, 441_661_725)
    assert.ok(near(usage?.cost, 100.2469), `cost summed, got ${usage?.cost}`)
    assert.equal(usage?.unpriced, 3)
    assert.equal(usage?.sessionCount, 87, 'sessions are added up too')
    assert.equal(usage?.since, '2026-12-04T00:00:00+08:00', 'the earliest since')
    assert.deepEqual(usage?.models, [
      { name: 'kodo2/deepseek-v4.1-flash-1017', calls: 5002, cost: usage?.models[0]?.cost ?? 0 },
      { name: 'kodo/glm-5.3', calls: 291, cost: 27.66 },
      { name: 'x/y', calls: 1, cost: 0.5 }
    ])
    assert.ok(near(usage?.models[0]?.cost, 62.12), `model cost summed, got ${usage?.models[0]?.cost}`)
    assert.deepEqual(usage?.agents, [
      { name: 'claude', calls: 4700 },
      { name: 'bots/hermes', calls: 940 },
      { name: 'hermes', calls: 347 }
    ])
    assert.equal(view.quota, 'a.test:3425 · qa\nb.test:3425 · qb', 'one quota line per gateway, labelled')

    const week = await worker.request('toks.usage', { period: '7d' })
    assert.equal(week?.period, '7d')
    assert.deepEqual(
      [...new Set(urls.filter((url) => url.includes('/usage')).map((url) => url.split('period=')[1]))].sort(),
      ['7d', 'today'],
      'both gateways are asked, always with a period magpie knows'
    )
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    globalThis.fetch = realFetch
  }
})

test('one gateway down: the snapshot stays ok, the other gateway is shown, the dead one is flagged', async () => {
  try {
    const t0 = Date.now() - 10_000
    stubGateways(
      {
        'http://a.test:3425': {
          routes: [{ id: 1, time: new Date(t0).toISOString(), group: { name: 'GLM-5.3' }, done: true, ms: 6000, ttft: 1000, out: 900 }],
          usage: USAGE,
          statusline: 'qa'
        },
        'http://b.test:3425': { down: true }
      },
      []
    )
    const host = mockHost({ settings: { gatewayUrl: 'http://a.test:3425, http://b.test:3425' } })
    const worker = await mountWorker(main, { host })

    const view = await worker.request('toks.snapshot')
    assert.equal(view.ok, true)
    assert.deepEqual(view.gateways, [
      { url: 'http://a.test:3425', ok: true },
      { url: 'http://b.test:3425', ok: false, error: 'fetch failed', usageError: 'fetch failed' }
    ])
    assert.equal(view.rows.length, 1)
    assert.equal(view.rows[0]?.gateway, 'a.test:3425')
    assert.equal(view.usage?.calls, 4910, 'the dead gateway adds nothing')
    assert.equal(view.quota, 'a.test:3425 · qa')
    await worker.deactivate()
  } finally {
    globalThis.fetch = realFetch
  }
})

test('every gateway down keeps gateway_down', async () => {
  try {
    stubGateways({ 'http://a.test:3425': { down: true }, 'http://b.test:3425': { down: true } }, [])
    const host = mockHost({ settings: { gatewayUrl: 'http://a.test:3425, http://b.test:3425' } })
    const worker = await mountWorker(main, { host })

    const view = await worker.request('toks.snapshot')
    assert.equal(view.ok, false)
    assert.equal(view.reason, 'gateway_down')
    assert.equal(view.message, 'fetch failed')
    assert.equal(view.gateway, 'http://a.test:3425, http://b.test:3425')
    assert.deepEqual(view.rows, [])
    await worker.deactivate()
  } finally {
    globalThis.fetch = realFetch
  }
})

test('sessions fold every call of a session, and take the newest folder as the name', () => {
  const row = (over: Partial<import('./protocol').TokRow>): import('./protocol').TokRow => ({
    id: 'r',
    session: 's',
    agent: null,
    folder: null,
    model: 'GLM-5.3',
    effort: null,
    provider: null,
    phase: 'streaming',
    live: 10,
    decode: null,
    peak: null,
    out: 0,
    lastAt: 0,
    startedAt: 0,
    gateway: 'gw',
    ...over
  })
  const sessions = main.foldSessions(
    [
      row({ id: '1', session: 'a', folder: 'old/repo', lastAt: 100, live: 10 }),
      row({ id: '2', session: 'a', folder: 'new/repo', lastAt: 300, live: 40, model: 'DeepSeek V4.1' }),
      row({ id: '3', session: 'a', lastAt: 200, phase: 'thinking', live: null }),
      row({ id: '4', session: 'b', folder: null, lastAt: 50, phase: 'done', live: null, decode: 90, model: 'GLM-5.3' }),
      row({ id: '5', session: '', lastAt: 0 })
    ],
    new Set(['b'])
  )
  assert.deepEqual(
    sessions.map((session) => [session.id, session.name, session.active, session.live, session.current]),
    [
      ['b', 'b', 0, null, true], // the focused session first, even with nothing running
      ['a', 'new/repo', 3, 50, false] // 10 + 40, calls folded; the folder of the newest call
    ]
  )
  assert.deepEqual(sessions[1]?.models, ['DeepSeek V4.1', 'GLM-5.3'])
})

test('a session with no matching agent and a failing agents.list both leave the sessions whole', async () => {
  try {
    const t0 = Date.now() - 5_000
    stubTrace([
      { id: 1, time: new Date(t0).toISOString(), session: 'sess-a', folder: 'demo/repo', group: { name: 'GLM-5.3' }, done: false, contentAt: t0 + 4000, estTok: 100 },
      { id: 2, time: new Date(t0).toISOString(), session: 'sess-b', group: { name: 'DeepSeek V4.1' }, done: true, ms: 6000, ttft: 1000, out: 900 }
    ])
    // The host knows the sessions but none is working in them: no marker, nothing guessed.
    const unmatched = mockHost({
      settings: { gatewayUrl: 'http://gw.test' },
      results: { 'agents.list': { agents: [{ terminalId: null, title: null, agent: 'claude', state: 'working', stateStartedAt: 0, sessionId: 'orca-session' }] } }
    })
    let view = await (await mountWorker(main, { host: unmatched })).request('toks.snapshot')
    assert.deepEqual(view.sessions.map((session) => session.id).sort(), ['sess-a', 'sess-b'])
    assert.deepEqual(view.sessions.map((session) => session.current), [false, false])
    assert.equal(view.rows.length, 2, 'the rows are untouched')

    // agents.list throwing (no capability, an older Orca) is swallowed: sessions still complete.
    const broken = mockHost({
      settings: { gatewayUrl: 'http://gw.test' },
      results: {
        'agents.list': () => {
          throw new Error('capability_denied')
        }
      }
    })
    const worker = await mountWorker(main, { host: broken })
    view = await worker.request('toks.snapshot')
    assert.equal(view.ok, true)
    assert.deepEqual(view.sessions.map((session) => session.name).sort(), ['demo/repo', 'sess-b'])
    assert.ok(worker.logs.some((line) => line.includes('读取当前会话失败')), 'logged once, not thrown')
    await worker.deactivate()
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the session a working agent is in is marked and sorted first', async () => {
  try {
    const t0 = Date.now() - 5_000
    stubTrace([
      { id: 1, time: new Date(t0).toISOString(), session: 'sess-a', folder: 'demo/a', group: { name: 'GLM-5.3' }, done: false, contentAt: t0 + 4000, estTok: 100 },
      { id: 2, time: new Date(t0).toISOString(), session: 'sess-b', folder: 'demo/b', group: { name: 'DeepSeek V4.1' }, done: false, contentAt: t0 + 4000, estTok: 100 }
    ])
    const host = mockHost({
      settings: { gatewayUrl: 'http://gw.test' },
      results: {
        'agents.list': {
          agents: [
            { terminalId: null, title: null, agent: 'claude', state: 'working', stateStartedAt: 0, sessionId: 'sess-b' },
            { terminalId: null, title: null, agent: 'claude', state: 'done', stateStartedAt: 0, sessionId: 'sess-a' }
          ]
        }
      }
    })
    const worker = await mountWorker(main, { host })
    const view = await worker.request('toks.snapshot')
    assert.equal(host.refusals.length, 0, 'agent:read is declared in the manifest')
    assert.deepEqual(view.sessions.map((session) => [session.id, session.current]), [
      ['sess-b', true],
      ['sess-a', false]
    ])
    await worker.deactivate()
  } finally {
    globalThis.fetch = realFetch
  }
})

test("each gateway's usage is cached on its own, a failed fetch included", async () => {
  try {
    const urls: string[] = []
    const answers: Record<string, Answers> = {
      'http://a.test:3425': { usage: USAGE, statusline: 'qa' },
      'http://b.test:3425': { usage: USAGE_B, statusline: 'qb', usageDown: true }
    }
    stubGateways(answers, urls)
    const host = mockHost({ settings: { gatewayUrl: 'http://a.test:3425, http://b.test:3425' } })
    const worker = await mountWorker(main, { host })
    const usageOf = (base: string) => urls.filter((url) => url.startsWith(base) && url.includes('/usage')).length

    const first = await worker.request('toks.snapshot')
    assert.equal(first.usage?.calls, 4910, 'the gateway whose usage failed is skipped')
    assert.equal(first.gateways[1]?.usageError, 'HTTP 500', 'and says why')
    assert.equal(first.gateways[1]?.ok, true, 'its trace still works')
    assert.deepEqual([usageOf('http://a.test:3425'), usageOf('http://b.test:3425')], [1, 1])

    // Inside the minute nothing is refetched, not even the failed one once it is healthy again.
    answers['http://b.test:3425'] = { usage: USAGE_B, statusline: 'qb' }
    const second = await worker.request('toks.snapshot')
    assert.deepEqual([usageOf('http://a.test:3425'), usageOf('http://b.test:3425')], [1, 1])
    assert.equal(second.usage?.calls, 4910)
    assert.equal(second.gateways[1]?.usageError, 'HTTP 500')
    const today = await worker.request('toks.usage', { period: 'today' })
    assert.equal(today?.calls, 4910, 'the panel asking for today reads the same cache')
    assert.deepEqual([usageOf('http://a.test:3425'), usageOf('http://b.test:3425')], [1, 1])
    await worker.deactivate()
  } finally {
    globalThis.fetch = realFetch
  }
})
