// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { TokSnapshot, TokUsage } from './protocol'

const today: TokUsage = {
  period: 'today',
  since: '2026-12-05T00:00:00+08:00',
  calls: 4910,
  input: 351_641_781,
  output: 5_584_102,
  cacheRead: 441_661_695,
  cost: 90.2469,
  unpriced: 0,
  sessionCount: 80,
  models: [{ name: 'kodo2/deepseek-v4.1-flash-1017', calls: 4702, cost: 57.12 }],
  agents: [{ name: 'claude', calls: 4640 }],
  fetchedAt: 1
}

const streaming: TokSnapshot = {
  ok: true,
  gateway: 'http://127.0.0.1:3425',
  fetchedAt: 1,
  activeCount: 2,
  totalLive: 160,
  gateways: [{ url: 'http://127.0.0.1:3425', ok: true }],
  usage: today,
  quota: 'opencode-go 5h 0% 7d 100% Month 50%',
  sessions: [
    { id: 'a', name: 'demo/repo', models: ['GLM-5.3', 'DeepSeek V4.1'], active: 2, live: 120, lastAt: 1, current: true },
    { id: 'c', name: 'c0ffee12', models: ['GLM-5.3'], active: 0, live: null, lastAt: 0, current: false }
  ],
  rows: [
    {
      id: 'a',
      session: 'a',
      agent: 'claude',
      folder: 'demo/repo',
      model: 'GLM-5.3',
      effort: 'high',
      provider: 'opencode-go',
      phase: 'streaming',
      live: 120,
      decode: null,
      peak: 140,
      out: 900,
      lastAt: 1,
      startedAt: 1,
      gateway: '127.0.0.1:3425'
    },
    {
      id: 'b',
      session: 'b',
      agent: 'claude',
      folder: null,
      model: 'DeepSeek V4.1',
      effort: null,
      provider: null,
      phase: 'thinking',
      live: null,
      decode: null,
      peak: null,
      out: 0,
      lastAt: 1,
      startedAt: 1,
      gateway: '127.0.0.1:3425'
    },
    {
      id: 'c',
      session: 'c',
      agent: 'claude',
      folder: 'demo/repo',
      model: 'GLM-5.3',
      effort: null,
      provider: null,
      phase: 'done',
      live: null,
      decode: 180,
      peak: null,
      out: 900,
      lastAt: 1,
      startedAt: 1,
      gateway: '127.0.0.1:3425'
    }
  ]
}

test('shows live rates, thinking state and finished calls', async () => {
  const host = mockHost({ requests: { 'toks.snapshot': streaming } })
  const view = await mount(panel, { host })

  assert.ok(view.find({ text: /GLM-5\.3/ }), 'streaming row drawn')
  assert.ok(view.find({ text: /DeepSeek V4\.1/ }), 'thinking row drawn')
  const badges = view.findAll({ type: 'Badge' }).map((badge) => badge.text)
  assert.ok(badges.includes('合计 160 tok/s'), `total badge, got ${badges.join(' | ')}`)
  assert.ok(badges.some((text) => text.includes('120')), `live badge, got ${badges.join(' | ')}`)
  assert.ok(badges.includes('思考中'), `thinking badge, got ${badges.join(' | ')}`)
  assert.ok(badges.some((text) => text.includes('180')), `decode badge, got ${badges.join(' | ')}`)

  assert.ok(view.find({ text: '$90.25' }), 'today cost drawn')
  assert.ok(view.find({ text: /4,910 次调用/ }), 'calls drawn')
  assert.ok(view.find({ text: /输出 5\.58M/ }), 'tokens drawn')
  assert.ok(view.find({ text: /kodo2\/deepseek-v4\.1-flash-1017/ }), 'top model drawn')
  assert.ok(view.find({ text: /5h 0% 7d 100%/ }), 'quota drawn')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('another period is fetched from the worker when its button is pressed', async () => {
  const asked: string[] = []
  const host = mockHost({
    requests: {
      'toks.snapshot': streaming,
      'toks.usage': (input) => {
        asked.push(input.period)
        return input.period === '7d' ? { ...today, period: '7d', calls: 30123, cost: 512.5 } : null
      }
    }
  })
  const view = await mount(panel, { host })

  await view.press({ type: 'Button', text: '7 天' })
  assert.deepEqual(asked, ['7d'])
  assert.ok(view.find({ text: '$512.50' }), 'week cost drawn')
  assert.ok(view.find({ text: /30,123 次调用/ }), 'week calls drawn')
  assert.equal(view.find({ text: '$90.25' }), null, 'today replaced')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('says so when the gateway is down', async () => {
  const host = mockHost({
    requests: {
      'toks.snapshot': {
        ok: false,
        reason: 'gateway_down',
        message: 'fetch failed',
        rows: [],
        activeCount: 0,
        totalLive: null,
        sessions: [],
        gateway: 'http://127.0.0.1:3425',
        gateways: [{ url: 'http://127.0.0.1:3425', ok: false, error: 'fetch failed' }],
        fetchedAt: 1
      }
    }
  })
  const view = await mount(panel, { host })
  assert.match(view.summary().join('\n'), /连不上本地网关/)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('folds the calls into sessions, the focused one first', async () => {
  const host = mockHost({ requests: { 'toks.snapshot': streaming } })
  const view = await mount(panel, { host })

  assert.ok(view.find({ text: '按会话' }), 'session block drawn')
  assert.ok(view.find({ type: 'Badge', text: '当前会话' }), 'current session marked')
  assert.ok(view.find({ text: 'GLM-5.3 + DeepSeek V4.1 · 2 个进行中' }), 'models and active calls')
  assert.ok(view.find({ text: '120 tok/s' }), 'session rate drawn')
  assert.ok(view.find({ text: 'GLM-5.3 · 已完成' }), 'a finished session with no folder shows its short id')
  assert.ok(view.find({ text: /1 个网关 · 2 个进行中/ }), 'the global total stays')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('shows which gateway a row came from, how many gateways there are, and the ones that do not answer', async () => {
  const host = mockHost({
    requests: {
      'toks.snapshot': {
        ...streaming,
        gateways: [
          { url: 'http://a.test:3425', ok: true },
          { url: 'http://b.test:3425', ok: false, error: 'fetch failed' }
        ],
        quota: 'a.test:3425 · opencode-go 5h 0% 7d 100% Month 50%'
      }
    }
  })
  const view = await mount(panel, { host })

  assert.ok(view.find({ text: /127\.0\.0\.1:3425 · demo\/repo/ }), 'row labelled with its gateway')
  assert.ok(view.find({ text: /2 个网关 · 2 个进行中/ }), 'gateway count drawn')
  assert.ok(view.find({ text: /连不上 http:\/\/b\.test:3425：fetch failed/ }), 'the dead gateway is named')
  assert.ok(view.find({ text: /配额：\s*a\.test:3425 · opencode-go/ }), 'quota line labelled')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
