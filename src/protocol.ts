// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
export {}

/** One model call magpie is serving, or served recently. */
export type TokRow = {
  /** Claude Code session id (magpie's `session`), or the route id when the call has none. */
  id: string
  session: string
  agent: string | null
  folder: string | null
  /** Routed group name, e.g. "GLM-5.3"; falls back to the raw model id. */
  model: string
  effort: string | null
  provider: string | null
  phase: 'thinking' | 'streaming' | 'done'
  /** Live output tok/s, measured from magpie's own running token estimate. */
  live: number | null
  /** Exact tok/s for a finished call: out / (ms - ttft). */
  decode: number | null
  /** Highest live rate seen this call. */
  peak: number | null
  /** Tokens the model has produced so far (estimated while streaming, exact when done). */
  out: number | null
  /** Epoch ms of the call's last streaming activity. */
  lastAt: number
  startedAt: number
  /** `host:port` of the gateway that served it, so rows from several machines can be told apart. */
  gateway: string
}

/** magpie's own rollups: `today`, the last 7 days, the last 30. */
export type UsagePeriod = 'today' | '7d' | '30d'

/** What the gateway was asked to do in a period, as magpie prices it. */
export type TokUsage = {
  period: UsagePeriod
  since: string
  calls: number
  input: number
  output: number
  cacheRead: number
  /** USD. */
  cost: number
  /** Calls magpie could not price. */
  unpriced: number
  sessionCount: number
  /** The five costliest `provider/model` routes. */
  models: { name: string; calls: number; cost: number }[]
  /** The five busiest callers. */
  agents: { name: string; calls: number }[]
  fetchedAt: number
}

/** One Claude Code session (magpie's `session`), its calls folded into one line. */
export type TokSession = {
  /** magpie's session id. */
  id: string
  /** The folder of its newest call that has one, else the id's first 8 characters. */
  name: string
  /** Distinct model names, newest call first. */
  models: string[]
  /** Calls of this session still in progress. */
  active: number
  /** Sum of its streaming calls' live rates; null when none is streaming. */
  live: number | null
  /** Epoch ms of its last activity. */
  lastAt: number
  /** The session the focused workspace's working agents are in; false when that cannot be told. */
  current: boolean
}

/** One of the configured gateways, and what happened when it was asked. */
export type TokGateway = {
  url: string
  /** Whether /v1/magpie/trace answered. */
  ok: boolean
  /** Why the trace request failed. */
  error?: string
  /** Why its usage could not be read, when the trace itself worked. */
  usageError?: string
}

export type TokSnapshot = {
  ok: boolean
  /** Why there are no rows: the gateway did not answer, or answered with something else. */
  reason?: 'gateway_down' | 'gateway_error'
  message?: string
  rows: TokRow[]
  /** Rows still streaming, thinking included. */
  activeCount: number
  /** Sum of the live rates of every streaming call, across every gateway. */
  totalLive: number | null
  /** The calls folded by session: the active ones, then up to five recently finished. */
  sessions: TokSession[]
  /** Every configured gateway, comma separated. */
  gateway: string
  /** Each configured gateway and whether it answered. */
  gateways: TokGateway[]
  /** Today's usage summed over the gateways, refreshed at most once a minute; null when none has any. */
  usage?: TokUsage | null
  /** magpie's quota text, one line per gateway (labelled when there are several); '' when it has none. */
  quota?: string
  fetchedAt: number
}

declare module 'orca' {
  interface PluginRequests {
    /** The current speed of every model call the gateway knows about. */
    'toks.snapshot': { output: TokSnapshot }
    /** Usage for one period; 7d and 30d are fetched only when asked for. */
    'toks.usage': { input: { period: UsagePeriod }; output: TokUsage | null }
  }
  interface PluginPanelEvents {
    /** Posted to every open panel after each poll. */
    'toks.changed': TokSnapshot
  }
}
