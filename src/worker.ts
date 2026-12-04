// The plugin's own worker. Orca starts it on the panel's first plugin.request and keeps it running
// while the plugin is enabled (a status bar item is contributed), so it polls on its own.
//
// Where the numbers come from: magpie, the local LLM gateway that every Claude Code session here
// goes through (ANTHROPIC_BASE_URL). Its /v1/magpie/trace lists the calls being served right now,
// with a running token estimate (`estTok`) and the byte-time it was taken at (`contentAt`), plus
// exact `out`, `ms` and `ttft` once a call finishes. So the live rate is ΔestTok/ΔcontentAt, and a
// finished call's exact rate is out/(ms-ttft). No token or key is needed: it is a local endpoint.
import type { OrcaWorkerApi } from 'orca/worker'
import type { TokRow, TokSnapshot } from './protocol'

const STATUS_BAR_ID = 'tok-speed'
const DEFAULT_GATEWAY = 'http://127.0.0.1:3425'
const DEFAULT_REFRESH_MS = 2000
const MIN_REFRESH_MS = 1000
/** Finished calls kept for the "last step" part of the panel. */
const DONE_ROWS = 6
/** A call whose byte clock has not moved this long is waiting on the model, not streaming. */
const STALE_MS = 8000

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
let stopped = false
let polling = true
let samples = new Map<string, Sample>()
let lastError = ''

/** Orca or the tests turn the poll off; the panel still answers on request. */
export function setPollingEnabled(enabled: boolean): void {
  polling = enabled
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
  const settings = await orca.settings.get()
  const gateway = String(settings['gatewayUrl'] ?? '').trim() || DEFAULT_GATEWAY
  try {
    const trace = await readTrace(gateway, AbortSignal.timeout(5000))
    const result = snapshot(trace.routes ?? [], gateway)
    if (lastError !== '') {
      lastError = ''
      orca.log('网关恢复')
    }
    return result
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

/** The status bar line, updated after each poll: the summed live rate of every streaming call. */
async function updateStatusBar(orca: OrcaWorkerApi, result: TokSnapshot): Promise<void> {
  const text =
    !result.ok
      ? 'tok/s –'
      : result.totalLive !== null
        ? `${Math.round(result.totalLive)} tok/s`
        : 'tok/s 空闲'
  const tone = !result.ok ? 'warning' : result.totalLive !== null ? 'accent' : 'neutral'
  const tooltip = !result.ok
    ? `连不上网关 ${result.gateway}：${result.message ?? ''}`
    : result.activeCount > 0
      ? `正在生成 ${result.activeCount} 个请求` +
        (result.totalLive !== null ? `，合计 ${Math.round(result.totalLive)} tok/s` : '')
      : '当前没有模型在生成'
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

export default function activate(orca: OrcaWorkerApi): void {
  stopped = false
  orca.panels.handle('toks.snapshot', async () => collect(orca))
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
  samples = new Map()
}
