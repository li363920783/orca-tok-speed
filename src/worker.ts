// The plugin's own worker. Orca starts it on the panel's first plugin.request and keeps it running
// while the plugin is enabled (a status bar item is contributed), so it polls on its own.
//
// Where the numbers come from: magpie, the local LLM gateway that every Claude Code session here
// goes through (ANTHROPIC_BASE_URL). Its /v1/magpie/trace lists the calls being served right now,
// with a running token estimate (`estTok`) and the byte-time it was taken at (`contentAt`), plus
// exact `out`, `ms` and `ttft` once a call finishes. So the live rate is ΔestTok/ΔcontentAt, and a
// finished call's exact rate is out/(ms-ttft). No token or key is needed: it is a local endpoint.
//
// The same gateway's /v1/magpie/usage has the cost and token rollups (38 KB for today, 655 KB for
// 7 days, 1.4 MB for 30), and /v1/magpie/statusline the quota line (49 bytes).
import { execFile } from 'node:child_process'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { TokRow, TokSnapshot, TokUsage, UsagePeriod } from './protocol'

const STATUS_BAR_ID = 'tok-speed'
const COMMAND_ID = 'tok-speed.usage'
const DEFAULT_GATEWAY = 'http://127.0.0.1:3425'
const DEFAULT_REFRESH_MS = 2000
const MIN_REFRESH_MS = 1000
/** Finished calls kept for the "last step" part of the panel. */
const DONE_ROWS = 6
/** A call whose byte clock has not moved this long is waiting on the model, not streaming. */
const STALE_MS = 8000
/** Today's usage rides the poll, but is refetched at most this often. */
const USAGE_TTL_MS = 60_000
const PERIODS: UsagePeriod[] = ['today', '7d', '30d']

type Route = {
  id?: number | string
  seq?: number
  time?: string
  agent?: string | null
  session?: string | null
  model?: string | null
  effort?: string | null
  provider?: string | null
  done?: boolean
  status?: number
  ms?: number
  out?: number
  ttft?: number
  bytes?: number
  contentAt?: number
  estTok?: number
  served?: string | null
  folder?: string | null
  group?: { name?: string } | null
}

type Trace = { routes?: Route[] }

/** Last sample per route, so the next poll can turn it into a rate. */
type Sample = { estTok: number; contentAt: number; live: number | null; peak: number | null }

let timer: ReturnType<typeof setInterval> | undefined
let settingsSub: { dispose(): void } | undefined
let cmdSub: { dispose(): void } | undefined
let stopped = false
let polling = true
let externalCli = true
let samples = new Map<string, Sample>()
let lastError = ''
let lastUsageError = ''
let usageCache: { gateway: string; at: number; usage: TokUsage | null; quota: string } | null = null

/** Orca or the tests turn the poll off; the panel still answers on request. */
export function setPollingEnabled(enabled: boolean): void {
  polling = enabled
}

/** The tests keep the command from shelling out to the Orca CLI. */
export function setExternalCliEnabled(enabled: boolean): void {
  externalCli = enabled
}

const rate = (tokens: number, ms: number): number | null => (ms > 200 ? (tokens / ms) * 1000 : null)

/** The routed model's display name, from `group.name` ("GLM-5.3") or the raw id. */
function modelName(route: Route): string {
  const name = route.group?.name
  if (name) return name
  const raw = route.served ?? route.model ?? '?'
  return raw.replace(/^group\//, '')
}

function startedAt(route: Route): number {
  const t = route.time ? Date.parse(route.time) : Number.NaN
  return Number.isFinite(t) ? t : Date.now()
}

function toRow(route: Route, prev: Sample | undefined, now = Date.now()): { row: TokRow; sample: Sample } {
  const id = String(route.id ?? route.seq ?? `${route.session}-${route.time}`)
  const done = route.done === true
  const est = route.estTok ?? 0
  const at = route.contentAt ?? 0

  let sample: Sample = prev ?? { estTok: est, contentAt: at, live: null, peak: null }
  if (!done) {
    const dEst = est - sample.estTok
    const dAt = at - sample.contentAt
    // A new sample only counts once magpie's own byte clock has moved.
    if (dAt >= 200 && dEst >= 0) {
      sample = { estTok: est, contentAt: at, live: rate(dEst, dAt), peak: sample.peak }
    } else {
      sample = { ...sample, estTok: est, contentAt: at }
    }
    if (sample.live !== null && (sample.peak === null || sample.live > sample.peak)) {
      sample.peak = sample.live
    }
  }

  // Magpie stops moving `contentAt` while the model is between tokens (or still thinking), so a
  // call counts as streaming only while that clock is fresh.
  const streaming = !done && est > 0 && at > 0 && now - at <= STALE_MS
  const decode = done ? rate(route.out ?? 0, (route.ms ?? 0) - (route.ttft ?? 0)) : null

  return {
    sample,
    row: {
      id,
      session: route.session ?? '',
      agent: route.agent ?? null,
      folder: route.folder ?? null,
      model: modelName(route),
      effort: route.effort ?? null,
      provider: route.provider ?? null,
      phase: done ? 'done' : streaming ? 'streaming' : 'thinking',
      live: !done && streaming ? sample.live : null,
      decode,
      peak: sample.peak,
      out: done ? (route.out ?? null) : streaming ? est : null,
      lastAt: done ? startedAt(route) + (route.ms ?? 0) : at || startedAt(route),
      startedAt: startedAt(route)
    }
  }
}

async function readTrace(gateway: string, signal: AbortSignal): Promise<Trace> {
  const response = await fetch(`${gateway.replace(/\/+$/, '')}/v1/magpie/trace`, { signal })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return (await response.json()) as Trace
}

type UsagePayload = {
  since?: string
  calls?: number
  input?: number
  output?: number
  cache_read?: number
  cost?: number
  unpriced?: number
  sessionCount?: number
  models?: { provider?: string; model?: string; calls?: number; cost?: number }[]
  agents?: { id?: string; calls?: number }[]
}

const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)

async function readUsage(base: string, period: UsagePeriod, signal: AbortSignal): Promise<TokUsage> {
  // Always a period magpie knows: anything else answers with its 30-day rollup (1.4 MB).
  const response = await fetch(`${base}/v1/magpie/usage?period=${period}`, { signal })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const body = (await response.json()) as UsagePayload
  return {
    period,
    since: typeof body.since === 'string' ? body.since : '',
    calls: num(body.calls),
    input: num(body.input),
    output: num(body.output),
    cacheRead: num(body.cache_read),
    cost: num(body.cost),
    unpriced: num(body.unpriced),
    sessionCount: num(body.sessionCount),
    models: (body.models ?? [])
      .map((model) => ({
        name: [model.provider, model.model].filter(Boolean).join('/') || '?',
        calls: num(model.calls),
        cost: num(model.cost)
      }))
      .sort((a, b) => b.cost - a.cost)
      .slice(0, 5),
    agents: (body.agents ?? [])
      .map((agent) => ({ name: agent.id ?? '?', calls: num(agent.calls) }))
      .sort((a, b) => b.calls - a.calls)
      .slice(0, 5),
    fetchedAt: Date.now()
  }
}

async function readQuota(base: string, signal: AbortSignal): Promise<string> {
  const response = await fetch(`${base}/v1/magpie/statusline`, { signal })
  return response.ok ? (await response.text()).trim() : ''
}

/** Today's usage and the quota line, refetched at most once a minute; a failure never fails the poll. */
async function todayUsage(
  orca: OrcaWorkerApi,
  gateway: string
): Promise<{ usage: TokUsage | null; quota: string }> {
  if (usageCache && usageCache.gateway === gateway && Date.now() - usageCache.at < USAGE_TTL_MS) {
    return usageCache
  }
  const base = gateway.replace(/\/+$/, '')
  const signal = AbortSignal.timeout(5000)
  const [usage, quota] = await Promise.all([
    readUsage(base, 'today', signal).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      if (message !== lastUsageError) {
        lastUsageError = message
        orca.log(`读取用量失败：${message}`)
      }
      return null
    }),
    readQuota(base, signal).catch(() => '')
  ])
  usageCache = { gateway, at: Date.now(), usage, quota }
  return usageCache
}

async function gatewayOf(orca: OrcaWorkerApi): Promise<string> {
  const settings = await orca.settings.get()
  return String(settings['gatewayUrl'] ?? '').trim() || DEFAULT_GATEWAY
}

function snapshot(routes: Route[], gateway: string): TokSnapshot {
  const now = Date.now()
  const next = new Map<string, Sample>()
  const live: TokRow[] = []
  const done: TokRow[] = []

  for (const route of routes) {
    const id = String(route.id ?? route.seq ?? '')
    const { row, sample } = toRow(route, samples.get(id), now)
    next.set(row.id, sample)
    ;(row.phase === 'done' ? done : live).push(row)
  }
  samples = next

  live.sort((a, b) => b.startedAt - a.startedAt)
  done.sort((a, b) => b.lastAt - a.lastAt)
  const rows = [...live, ...done.slice(0, DONE_ROWS)]
  const streaming = live.filter((row) => row.phase === 'streaming')
  const rates = streaming.map((row) => row.live).filter((n): n is number => n !== null)

  return {
    ok: true,
    rows,
    activeCount: live.length,
    totalLive: rates.length > 0 ? rates.reduce((sum, n) => sum + n, 0) : null,
    gateway,
    fetchedAt: now
  }
}

function failed(reason: 'gateway_down' | 'gateway_error', message: string, gateway: string): TokSnapshot {
  return { ok: false, reason, message, rows: [], activeCount: 0, totalLive: null, gateway, fetchedAt: Date.now() }
}

async function collect(orca: OrcaWorkerApi): Promise<TokSnapshot> {
  const gateway = await gatewayOf(orca)
  try {
    const trace = await readTrace(gateway, AbortSignal.timeout(5000))
    const result = snapshot(trace.routes ?? [], gateway)
    const { usage, quota } = await todayUsage(orca, gateway)
    if (lastError !== '') {
      lastError = ''
      orca.log('网关恢复')
    }
    return { ...result, usage, quota }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const reason = /fetch failed|ECONNREFUSED|ENOTFOUND|other side closed/i.test(message)
      ? 'gateway_down'
      : 'gateway_error'
    if (message !== lastError) {
      lastError = message
      orca.log(`读取 magpie 失败：${message}`)
    }
    return failed(reason, message, gateway)
  }
}

/** The status bar line, updated after each poll: the summed live rate of every streaming call, then today's cost. */
async function updateStatusBar(orca: OrcaWorkerApi, result: TokSnapshot): Promise<void> {
  const usage = result.usage
  const cost = usage ? ` · $${usage.cost.toFixed(2)}` : ''
  const text = !result.ok
    ? 'tok/s –'
    : (result.totalLive !== null ? `${Math.round(result.totalLive)} tok/s` : 'tok/s 空闲') + cost
  const tone = !result.ok ? 'warning' : result.totalLive !== null ? 'accent' : 'neutral'
  const state = !result.ok
    ? `连不上网关 ${result.gateway}：${result.message ?? ''}`
    : result.activeCount > 0
      ? `正在生成 ${result.activeCount} 个请求` +
        (result.totalLive !== null ? `，合计 ${Math.round(result.totalLive)} tok/s` : '')
      : '当前没有模型在生成'
  const tooltip = usage ? `${state} · 今日 ${usage.calls} 次调用 $${usage.cost.toFixed(2)}` : state
  try {
    await orca.host.call('statusBar.update', { id: STATUS_BAR_ID, text, tone, tooltip })
  } catch (error) {
    orca.log(`状态栏更新失败：${error instanceof Error ? error.message : String(error)}`)
  }
}

let pollingNow = false

async function pollOnce(orca: OrcaWorkerApi): Promise<void> {
  if (pollingNow || stopped) return
  pollingNow = true
  try {
    const result = await collect(orca)
    await updateStatusBar(orca, result)
    orca.panels.post('toks.changed', result)
  } catch (error) {
    orca.log(`轮询异常：${error instanceof Error ? error.message : String(error)}`)
  } finally {
    pollingNow = false
  }
}

function startPolling(orca: OrcaWorkerApi): void {
  if (!polling || stopped) return
  void pollOnce(orca)
  void orca.settings
    .get()
    .then((settings) => {
      if (stopped) return
      if (timer !== undefined) clearInterval(timer)
      const ms = Math.max(MIN_REFRESH_MS, Number(settings['refreshMs'] ?? DEFAULT_REFRESH_MS) || DEFAULT_REFRESH_MS)
      timer = setInterval(() => {
        void pollOnce(orca)
      }, ms)
    })
    .catch((error: unknown) => {
      orca.log(`读取设置失败：${error instanceof Error ? error.message : String(error)}`)
    })
}

/** Brings the panel forward. No host method opens a plugin panel; `orca plugin open` is the only way. */
async function revealPanel(orca: OrcaWorkerApi): Promise<void> {
  if (!externalCli) return
  const windows = process.platform === 'win32'
  const dirs = [
    path.dirname(process.execPath),
    '/Applications/Orca.app/Contents/Resources/bin',
    '/opt/homebrew/bin',
    '/usr/local/bin'
  ]
  const env = { ...process.env, PATH: [...dirs, process.env.PATH ?? ''].filter(Boolean).join(path.delimiter) }
  const run = (args: string[]): Promise<{ ok: boolean; stdout: string }> =>
    new Promise((resolve) => {
      execFile(
        windows ? 'orca.cmd' : 'orca',
        args,
        { env, timeout: 5000, shell: windows },
        (error, stdout) => resolve({ ok: !error, stdout: String(stdout ?? '') })
      )
    })
  try {
    if ((await run(['plugin', 'open', 'local.tok-speed', '--panel', 'tok-speed'])).ok) return
    // Installed from the catalog the key is <owner>.tok-speed, so ask Orca which one it is.
    const key = (await run(['plugin', 'list'])).stdout.match(/^([\w.-]+\.tok-speed)\s+/m)?.[1]
    if (key && (await run(['plugin', 'open', key, '--panel', 'tok-speed'])).ok) return
    if (orca.host.has('commands.run')) await orca.host.call('commands.run', { action: 'sidebar.right.toggle' })
  } catch (error) {
    orca.log(`打开面板失败：${error instanceof Error ? error.message : String(error)}`)
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  stopped = false
  orca.panels.handle('toks.snapshot', async () => collect(orca))
  orca.panels.handle('toks.usage', async (input, context) => {
    const period = PERIODS.includes(input?.period) ? input.period : 'today'
    const gateway = await gatewayOf(orca)
    if (period === 'today') return (await todayUsage(orca, gateway)).usage
    try {
      return await readUsage(gateway.replace(/\/+$/, ''), period, context.signal)
    } catch (error) {
      orca.log(`读取 ${period} 用量失败：${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  })
  cmdSub = orca.commands.register(COMMAND_ID, async () => {
    usageCache = null // a click means "now"
    const result = await collect(orca)
    await updateStatusBar(orca, result)
    orca.panels.post('toks.changed', result)
    await revealPanel(orca)
    if (!result.ok) return `连不上网关 ${result.gateway}`
    const usage = result.usage
    return usage
      ? `今日 ${usage.calls} 次调用 · 输出 ${usage.output} tok · $${usage.cost.toFixed(2)}`
      : '网关没有返回用量'
  })
  if (!polling) return
  startPolling(orca)
  settingsSub = orca.settings.onDidChange(() => startPolling(orca))
}

export function deactivate(): void {
  stopped = true
  if (timer !== undefined) {
    clearInterval(timer)
    timer = undefined
  }
  settingsSub?.dispose()
  settingsSub = undefined
  cmdSub?.dispose()
  cmdSub = undefined
  samples = new Map()
  usageCache = null
}
