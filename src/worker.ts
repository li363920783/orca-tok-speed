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
//
// Several machines may each run their own magpie, so the `gatewayUrl` setting takes a list of
// addresses. Every poll asks all of them at once, each request with its own timeout; one that does
// not answer is reported, never allowed to fail the snapshot or hide the others.
import { execFile } from 'node:child_process'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { TokGateway, TokRow, TokSession, TokSnapshot, TokUsage, UsagePeriod } from './protocol'

const STATUS_BAR_ID = 'tok-speed'
const COMMAND_ID = 'tok-speed.usage'
const DEFAULT_GATEWAY = 'http://127.0.0.1:3425'
const DEFAULT_REFRESH_MS = 2000
const MIN_REFRESH_MS = 1000
/** Finished calls kept for the "last step" part of the panel. */
const DONE_ROWS = 6
/** A call whose byte clock has not moved this long is waiting on the model, not streaming. */
const STALE_MS = 8000
/** Today's usage rides the poll, but is refetched at most this often, per gateway. */
const USAGE_TTL_MS = 60_000
/** One gateway that hangs must not hold the poll: every request gives up after this. */
const REQUEST_TIMEOUT_MS = 4000
/** More addresses than this in the setting are ignored. */
const MAX_GATEWAYS = 8
/** Sessions shown only for their recent work: this many finished ones, and no more. */
const DONE_SESSIONS = 5
/** A host call that hangs must not hold the poll. */
const HOST_TIMEOUT_MS = 1000
/** An `agents.list` failure is logged this often at most. */
const AGENT_ERROR_MS = 60_000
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

/** One gateway's today usage, kept for USAGE_TTL_MS. */
type UsageEntry = { at: number; usage: TokUsage | null; quota: string; error: string }

let timer: ReturnType<typeof setInterval> | undefined
let settingsSub: { dispose(): void } | undefined
let cmdSub: { dispose(): void } | undefined
let stopped = false
let polling = true
let externalCli = true
let samples = new Map<string, Sample>()
/** The last trace error logged per gateway, so a flapping one is not logged every poll. */
const lastError = new Map<string, string>()
let lastUsageError = ''
/** Today's usage and quota per gateway, each good for USAGE_TTL_MS. */
let usageCache = new Map<string, UsageEntry>()
/** When an `agents.list` failure was last logged, so a host without the capability does not flood the log. */
let lastAgentErrorAt = 0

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

function toRow(
  route: Route,
  prev: Sample | undefined,
  gateway: string,
  now = Date.now()
): { row: TokRow; sample: Sample } {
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
      startedAt: startedAt(route),
      gateway
    }
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** The setting's value as a list: comma, newline or space separated, no trailing slash, no repeats. */
export function parseGateways(raw: string): string[] {
  const seen = new Set<string>()
  const bases: string[] = []
  for (const part of raw.split(/[\s,]+/)) {
    const base = part.trim().replace(/\/+$/, '')
    if (base === '' || seen.has(base)) continue
    seen.add(base)
    bases.push(base)
    if (bases.length >= MAX_GATEWAYS) break
  }
  return bases.length > 0 ? bases : [DEFAULT_GATEWAY]
}

/** `host:port`, the short tag a row shows for the gateway it came from. */
function labelOf(base: string): string {
  try {
    return new URL(base).host
  } catch {
    return base
  }
}

async function readTrace(base: string, signal: AbortSignal): Promise<Trace> {
  const response = await fetch(`${base}/v1/magpie/trace`, { signal })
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

/** One gateway's rollup for a period, with every model and caller kept so several gateways can be summed. */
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
    models: (body.models ?? []).map((model) => ({
      name: [model.provider, model.model].filter(Boolean).join('/') || '?',
      calls: num(model.calls),
      cost: num(model.cost)
    })),
    agents: (body.agents ?? []).map((agent) => ({ name: agent.id ?? '?', calls: num(agent.calls) })),
    fetchedAt: Date.now()
  }
}

async function readQuota(base: string, signal: AbortSignal): Promise<string> {
  const response = await fetch(`${base}/v1/magpie/statusline`, { signal })
  return response.ok ? (await response.text()).trim() : ''
}

/**
 * The gateways' rollups as one: every total added up (sessions too, so a session seen on two
 * machines counts twice), the earliest `since`, models merged by name and callers by id, then the
 * five costliest models and five busiest callers. Null when no gateway answered.
 */
export function mergeUsage(period: UsagePeriod, parts: (TokUsage | null)[]): TokUsage | null {
  const list = parts.filter((part): part is TokUsage => part !== null)
  if (list.length === 0) return null
  const models = new Map<string, { name: string; calls: number; cost: number }>()
  const agents = new Map<string, { name: string; calls: number }>()
  const sum = { calls: 0, input: 0, output: 0, cacheRead: 0, cost: 0, unpriced: 0, sessionCount: 0 }
  let since = ''
  let sinceAt = Number.POSITIVE_INFINITY
  for (const part of list) {
    sum.calls += part.calls
    sum.input += part.input
    sum.output += part.output
    sum.cacheRead += part.cacheRead
    sum.cost += part.cost
    sum.unpriced += part.unpriced
    sum.sessionCount += part.sessionCount
    const at = Date.parse(part.since)
    if (part.since !== '' && Number.isFinite(at) && at < sinceAt) {
      sinceAt = at
      since = part.since
    }
    for (const model of part.models) {
      const known = models.get(model.name)
      if (known) {
        known.calls += model.calls
        known.cost += model.cost
      } else {
        models.set(model.name, { ...model })
      }
    }
    for (const agent of part.agents) {
      const known = agents.get(agent.name)
      if (known) known.calls += agent.calls
      else agents.set(agent.name, { ...agent })
    }
  }
  return {
    period,
    since,
    ...sum,
    models: [...models.values()].sort((a, b) => b.cost - a.cost).slice(0, 5),
    agents: [...agents.values()].sort((a, b) => b.calls - a.calls).slice(0, 5),
    fetchedAt: Date.now()
  }
}

/** Today's usage and the quota line of each gateway, refetched at most once a minute; a failure never fails the poll. */
async function todayUsage(orca: OrcaWorkerApi, bases: string[]): Promise<Map<string, UsageEntry>> {
  const now = Date.now()
  const entries = await Promise.all(
    bases.map(async (base): Promise<UsageEntry> => {
      const cached = usageCache.get(base)
      if (cached && now - cached.at < USAGE_TTL_MS) return cached
      let error = ''
      const [usage, quota] = await Promise.all([
        readUsage(base, 'today', AbortSignal.timeout(REQUEST_TIMEOUT_MS)).catch((failure: unknown) => {
          error = messageOf(failure)
          if (error !== lastUsageError) {
            lastUsageError = error
            orca.log(`读取用量失败（${base}）：${error}`)
          }
          return null
        }),
        readQuota(base, AbortSignal.timeout(REQUEST_TIMEOUT_MS)).catch(() => '')
      ])
      const entry: UsageEntry = { at: Date.now(), usage, quota, error }
      usageCache.set(base, entry)
      return entry
    })
  )
  return new Map(bases.map((base, index) => [base, entries[index] as UsageEntry]))
}

async function gatewaySetting(orca: OrcaWorkerApi): Promise<string> {
  const settings = await orca.settings.get()
  return String(settings['gatewayUrl'] ?? '').trim() || DEFAULT_GATEWAY
}

/** What one gateway answered to the trace request. */
type Traced = { base: string; routes: Route[] | null; error: string }

/**
 * The calls folded by session: every session with a call in progress, plus the DONE_SESSIONS most
 * recently active of the rest. Sorted with the focused one first, then by live rate, then by
 * recency. A call with no session is left out; it still has its own row.
 */
export function foldSessions(rows: TokRow[], current: Set<string>): TokSession[] {
  const byId = new Map<string, TokRow[]>()
  for (const row of rows) {
    if (row.session === '') continue
    const list = byId.get(row.session)
    if (list) list.push(row)
    else byId.set(row.session, [row])
  }
  const sessions: TokSession[] = []
  for (const [id, list] of byId) {
    list.sort((a, b) => b.lastAt - a.lastAt)
    const rates = list.map((row) => row.live).filter((n): n is number => n !== null)
    const models: string[] = []
    for (const row of list) if (!models.includes(row.model)) models.push(row.model)
    sessions.push({
      id,
      name: list.find((row) => row.folder)?.folder ?? id.slice(0, 8),
      models,
      active: list.filter((row) => row.phase !== 'done').length,
      live: rates.length > 0 ? rates.reduce((sum, n) => sum + n, 0) : null,
      lastAt: list[0]?.lastAt ?? 0,
      current: current.has(id)
    })
  }
  const finished = sessions
    .filter((session) => session.active === 0)
    .sort((a, b) => b.lastAt - a.lastAt)
    .slice(0, DONE_SESSIONS)
  return [...sessions.filter((session) => session.active > 0), ...finished].sort(
    (a, b) => Number(b.current) - Number(a.current) || (b.live ?? -1) - (a.live ?? -1) || b.lastAt - a.lastAt
  )
}

/** The session ids of the focused workspace's working (or blocked) agents; empty when Orca cannot say. */
async function currentSessions(orca: OrcaWorkerApi): Promise<Set<string>> {
  const ids = new Set<string>()
  if (!orca.host.has('agents.list')) return ids
  try {
    const answer = await orca.host.call('agents.list', undefined, { signal: AbortSignal.timeout(HOST_TIMEOUT_MS) })
    for (const agent of answer.agents) {
      if ((agent.state === 'working' || agent.state === 'blocked') && agent.sessionId) ids.add(agent.sessionId)
    }
  } catch (error) {
    // No capability, no host support or a foreign session id: the marker just does not show.
    const now = Date.now()
    if (now - lastAgentErrorAt >= AGENT_ERROR_MS) {
      lastAgentErrorAt = now
      orca.log(`读取当前会话失败：${messageOf(error)}`)
    }
  }
  return ids
}

function snapshot(
  traced: Traced[],
  current: Set<string>
): { rows: TokRow[]; activeCount: number; totalLive: number | null; sessions: TokSession[] } {
  const now = Date.now()
  const next = new Map<string, Sample>()
  const live: TokRow[] = []
  const done: TokRow[] = []
  const all: TokRow[] = []

  for (const { base, routes } of traced) {
    if (routes === null) continue
    const label = labelOf(base)
    for (const route of routes) {
      // Route ids are only unique inside one gateway, so the sample key carries the gateway too.
      const key = `${base}\n${String(route.id ?? route.seq ?? '')}`
      const { row, sample } = toRow(route, samples.get(key), label, now)
      next.set(key, sample)
      all.push(row)
      ;(row.phase === 'done' ? done : live).push(row)
    }
  }
  samples = next

  live.sort((a, b) => b.startedAt - a.startedAt)
  done.sort((a, b) => b.lastAt - a.lastAt)
  const rows = [...live, ...done.slice(0, DONE_ROWS)]
  const streaming = live.filter((row) => row.phase === 'streaming')
  const rates = streaming.map((row) => row.live).filter((n): n is number => n !== null)

  return {
    rows,
    activeCount: live.length,
    totalLive: rates.length > 0 ? rates.reduce((sum, n) => sum + n, 0) : null,
    sessions: foldSessions(all, current)
  }
}

function failed(
  reason: 'gateway_down' | 'gateway_error',
  message: string,
  gateway: string,
  gateways: TokGateway[]
): TokSnapshot {
  return {
    ok: false,
    reason,
    message,
    rows: [],
    activeCount: 0,
    totalLive: null,
    sessions: [],
    gateway,
    gateways,
    fetchedAt: Date.now()
  }
}

async function collect(orca: OrcaWorkerApi): Promise<TokSnapshot> {
  const bases = parseGateways(await gatewaySetting(orca))
  const gateway = bases.join(', ')
  const traced = await Promise.all(
    bases.map(async (base): Promise<Traced> => {
      try {
        const trace = await readTrace(base, AbortSignal.timeout(REQUEST_TIMEOUT_MS))
        if (lastError.delete(base)) orca.log(`网关恢复：${base}`)
        return { base, routes: trace.routes ?? [], error: '' }
      } catch (error) {
        const message = messageOf(error)
        if (lastError.get(base) !== message) {
          lastError.set(base, message)
          orca.log(`读取 magpie 失败（${base}）：${message}`)
        }
        return { base, routes: null, error: message }
      }
    })
  )
  const up = traced.filter((entry) => entry.routes !== null)

  // Nothing to show when not one gateway answered; the reason is the first one's, as it always was.
  if (up.length === 0) {
    const message = traced[0]?.error ?? 'fetch failed'
    const reason = /fetch failed|ECONNREFUSED|ENOTFOUND|other side closed/i.test(message)
      ? 'gateway_down'
      : 'gateway_error'
    return failed(reason, message, gateway, traced.map((entry) => ({ url: entry.base, ok: false, error: entry.error })))
  }

  const [entries, current] = await Promise.all([
    todayUsage(
      orca,
      up.map((entry) => entry.base)
    ),
    currentSessions(orca)
  ])
  const gateways: TokGateway[] = traced.map((entry) => {
    const usage = entries.get(entry.base)
    if (entry.routes === null) return { url: entry.base, ok: false, error: entry.error, usageError: entry.error }
    return {
      url: entry.base,
      ok: true,
      ...(usage && usage.error !== '' ? { usageError: usage.error } : {})
    }
  })
  const quota = up
    .map((entry) => {
      const line = entries.get(entry.base)?.quota ?? ''
      if (line === '') return ''
      return bases.length > 1 ? `${labelOf(entry.base)} · ${line}` : line
    })
    .filter((line) => line !== '')
  return {
    ok: true,
    ...snapshot(up, current),
    gateway,
    gateways,
    usage: mergeUsage(
      'today',
      up.map((entry) => entries.get(entry.base)?.usage ?? null)
    ),
    quota: quota.join('\n'),
    fetchedAt: Date.now()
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
  orca.panels.handle('toks.usage', async (input) => {
    const period = PERIODS.includes(input?.period) ? input.period : 'today'
    const bases = parseGateways(await gatewaySetting(orca))
    if (period === 'today') {
      const entries = await todayUsage(orca, bases)
      return mergeUsage(
        'today',
        bases.map((base) => entries.get(base)?.usage ?? null)
      )
    }
    const parts = await Promise.all(
      bases.map((base) =>
        readUsage(base, period, AbortSignal.timeout(REQUEST_TIMEOUT_MS)).catch((error: unknown) => {
          orca.log(`读取 ${period} 用量失败（${base}）：${messageOf(error)}`)
          return null
        })
      )
    )
    return mergeUsage(period, parts)
  })
  cmdSub = orca.commands.register(COMMAND_ID, async () => {
    usageCache = new Map() // a click means "now"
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
  usageCache = new Map()
  lastError.clear()
}
