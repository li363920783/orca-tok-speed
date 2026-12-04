// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { TokSnapshot } from './protocol'

const streaming: TokSnapshot = {
  ok: true,
  gateway: 'http://127.0.0.1:3425',
  fetchedAt: 1,
  activeCount: 2,
  totalLive: 160,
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
      startedAt: 1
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
      startedAt: 1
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
      startedAt: 1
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
        gateway: 'http://127.0.0.1:3425',
        fetchedAt: 1
      }
    }
  })
  const view = await mount(panel, { host })
  assert.match(view.summary().join('\n'), /连不上本地网关/)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
