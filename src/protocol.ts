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
}

export type TokSnapshot = {
  ok: boolean
  /** Why there are no rows: the gateway did not answer, or answered with something else. */
  reason?: 'gateway_down' | 'gateway_error'
  message?: string
  rows: TokRow[]
  /** Rows still streaming, thinking included. */
  activeCount: number
  /** Sum of the live rates of every streaming call. */
  totalLive: number | null
  gateway: string
  fetchedAt: number
}

declare module 'orca' {
  interface PluginRequests {
    /** The current speed of every model call the gateway knows about. */
    'toks.snapshot': { output: TokSnapshot }
  }
  interface PluginPanelEvents {
    /** Posted to every open panel after each poll. */
    'toks.changed': TokSnapshot
  }
}
