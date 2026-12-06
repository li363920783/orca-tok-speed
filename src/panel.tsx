// No build step: Orca strips the types and compiles the JSX when the panel loads.
// The worker polls magpie (this machine's LLM gateway) and posts every change here.
import {
  atom,
  Badge,
  Button,
  Callout,
  EmptyState,
  Heading,
  plugin,
  read,
  Row,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  type PanelContext
} from 'orca'
import type { TokRow, TokSession, TokSnapshot, TokUsage, UsagePeriod } from './protocol'

/** What the worker last reported; null until it answers. */
const snapshot = atom<TokSnapshot | null>(null)
/** The usage the 用量 section shows: today's, or another period once it is picked. */
const usage = atom<TokUsage | null>(null)
const period = atom<UsagePeriod>('today')
const usageBusy = atom(false)

const PERIOD_LABEL: Record<UsagePeriod, string> = { today: '今日', '7d': '7 天', '30d': '30 天' }

const decimals = (n: number) => (n >= 100 ? Math.round(n).toString() : n.toFixed(1))
const money = (n: number) => `$${n.toFixed(2)}`
const count = (n: number) => Math.round(n).toLocaleString('en-US')

function compact(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`
  return String(Math.round(n))
}

function choose(next: UsagePeriod): void {
  set(period, next)
  set(usageBusy, true)
  void plugin.request('toks.usage', { period: next }).then(
    (answer) => {
      set(usage, answer)
      set(usageBusy, false)
    },
    () => set(usageBusy, false)
  )
}

function badger(row: TokRow) {
  if (row.phase === 'streaming' && row.live !== null) return `⚡ ${decimals(row.live)} tok/s`
  if (row.phase === 'streaming') return '采集中'
  if (row.decode !== null) return `${decimals(row.decode)} tok/s`
  return '—'
}

function RowView({ row }: { row: TokRow }) {
  const sub = [row.gateway, row.folder, row.effort ? `effort ${row.effort}` : null, row.provider]
    .filter(Boolean)
    .join(' · ')
  return (
    <Stack gap="xs">
      <Row justify="between" gap="sm">
        <Text weight="medium" truncate>
          {row.model}
        </Text>
        {row.phase === 'streaming' ? (
          <Badge tone="accent">{badger(row)}</Badge>
        ) : row.phase === 'thinking' ? (
          <Badge tone="neutral">思考中</Badge>
        ) : (
          <Badge tone="neutral">{badger(row)}</Badge>
        )}
      </Row>
      {sub ? (
        <Text muted size="xs" truncate>
          {sub}
        </Text>
      ) : null}
      {row.out !== null ? (
        <Text muted size="xs">
          {Math.round(row.out)} tok
          {row.peak !== null && row.phase !== 'done' ? ` · 峰值 ${decimals(row.peak)} tok/s` : ''}
        </Text>
      ) : null}
    </Stack>
  )
}

/** Up to two model names, then "+N" for the rest. */
function modelsOf(session: TokSession): string {
  const names = session.models.slice(0, 2).join(' + ')
  const rest = session.models.length - 2
  return rest > 0 ? `${names} +${rest}` : names
}

function SessionView({ session }: { session: TokSession }) {
  const rate = session.live !== null ? `${decimals(session.live)} tok/s` : session.active > 0 ? '采集中' : '—'
  return (
    <Row justify="between" align="center" gap="sm">
      <Stack gap="none">
        <Row gap="xs" align="center">
          <Text weight={session.current ? 'semibold' : 'medium'} tone={session.current ? 'accent' : undefined} truncate>
            {session.name}
          </Text>
          {session.current ? <Badge tone="accent">当前会话</Badge> : null}
        </Row>
        <Text muted size="xs" truncate>
          {modelsOf(session)} · {session.active > 0 ? `${session.active} 个进行中` : '已完成'}
        </Text>
      </Stack>
      <Text tone={session.live !== null ? 'accent' : undefined} size="xs">
        {rate}
      </Text>
    </Row>
  )
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('toks.changed', (payload) => {
      set(snapshot, payload)
      if (read(period) === 'today') set(usage, payload.usage ?? null)
    })
  )
  void plugin.request('toks.snapshot').then(
    (answer) => {
      set(snapshot, answer)
      set(usage, answer.usage ?? null)
    },
    () => undefined
  )
}

function UsageSection({ quota }: { quota: string }) {
  const current = read(usage)
  const selected = read(period)
  const busy = read(usageBusy)

  return (
    <Stack gap="sm">
      <Separator />
      <Row justify="between" align="center">
        <Text muted size="xs" weight="medium">
          用量
        </Text>
        <Row gap="xs">
          {(Object.keys(PERIOD_LABEL) as UsagePeriod[]).map((key) => (
            <Button
              key={key}
              size="xs"
              variant={key === selected ? 'outline' : 'ghost'}
              disabled={key === selected}
              onPress={() => choose(key)}
            >
              {PERIOD_LABEL[key]}
            </Button>
          ))}
        </Row>
      </Row>
      {busy ? (
        <Spinner label="读取用量" labelHidden={false} />
      ) : current === null ? (
        <Text muted size="xs">
          网关没有返回用量数据
        </Text>
      ) : (
        <Stack gap="xs">
          <Row justify="between" align="center" gap="sm">
            <Text weight="medium">{money(current.cost)}</Text>
            <Text muted size="xs">
              {count(current.calls)} 次调用
              {current.unpriced > 0 ? `（${count(current.unpriced)} 次未计价）` : ''} · {count(current.sessionCount)} 个会话
            </Text>
          </Row>
          <Text muted size="xs">
            输入 {compact(current.input)} · 输出 {compact(current.output)} · 缓存读 {compact(current.cacheRead)} tok
          </Text>
          {current.models.map((model) => (
            <Row key={model.name} justify="between" align="center" gap="sm">
              <Text size="xs" truncate>
                {model.name}
              </Text>
              <Text muted size="xs">
                {count(model.calls)} 次 · {money(model.cost)}
              </Text>
            </Row>
          ))}
          {current.agents.length > 0 ? (
            <Text muted size="xs">
              调用方：{current.agents.map((agent) => `${agent.name} ${count(agent.calls)}`).join(' · ')}
            </Text>
          ) : null}
          {quota
            ? quota.split('\n').map((line) => (
                <Text muted size="xs" key={line}>
                  配额：{line}
                </Text>
              ))
            : null}
        </Stack>
      )}
    </Stack>
  )
}

export default function Panel() {
  const data = read(snapshot)

  if (data === null) {
    return (
      <Stack gap="md">
        <Heading>模型速度</Heading>
        <Spinner label="读取中" labelHidden={false} />
      </Stack>
    )
  }

  if (!data.ok) {
    return (
      <Stack gap="md">
        <Heading>模型速度</Heading>
        <Callout tone="warning" title="连不上本地网关">
          请确认 magpie 在 {data.gateway} 上运行（{data.message ?? data.reason}）。
        </Callout>
        <Text muted size="xs">
          数字来自 magpie 的 /v1/magpie/trace：每个正在生成的请求的实时 token 增速，以及完成后的精确速度。
        </Text>
      </Stack>
    )
  }

  const active = data.rows.filter((row) => row.phase !== 'done')
  const done = data.rows.filter((row) => row.phase === 'done')
  // Two machines can hand out the same route id, so a row's key carries its gateway.
  const keyOf = (row: TokRow) => `${row.gateway}:${row.id}`
  const broken = data.gateways.filter((gateway) => !gateway.ok || gateway.usageError)

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading>模型速度</Heading>
        <Badge tone={data.totalLive !== null ? 'accent' : 'neutral'}>
          {data.totalLive !== null ? `合计 ${decimals(data.totalLive)} tok/s` : '空闲'}
        </Badge>
      </Row>

      {data.sessions.length > 0 ? (
        <Stack gap="sm">
          <Text muted size="xs" weight="medium">
            按会话
          </Text>
          {data.sessions.map((session) => (
            <SessionView session={session} key={session.id} />
          ))}
          <Separator />
        </Stack>
      ) : null}

      {active.length === 0 ? (
        <EmptyState title="当前没有模型在生成" description="按设置的间隔刷新；生成时会显示实时 tok/s。" icon="gauge" />
      ) : (
        <Stack gap="sm">
          {active.map((row) => (
            <RowView row={row} key={keyOf(row)} />
          ))}
        </Stack>
      )}

      {done.length > 0 ? (
        <Stack gap="sm">
          <Separator />
          <Text muted size="xs" weight="medium">
            最近完成（精确：输出 token ÷ 解码耗时）
          </Text>
          {done.map((row) => (
            <RowView row={row} key={keyOf(row)} />
          ))}
        </Stack>
      ) : null}

      <UsageSection quota={data.quota ?? ''} />

      <Row justify="between" align="center">
        <Button
          variant="ghost"
          size="sm"
          icon="refresh"
          onPress={() => void plugin.request('toks.snapshot').then((answer) => set(snapshot, answer), () => undefined)}
        >
          刷新
        </Button>
        <Text muted size="xs">
          {data.gateways.length} 个网关 · {data.activeCount} 个进行中
        </Text>
      </Row>
      {broken.map((gateway) => (
        <Text muted size="xs" key={gateway.url}>
          {gateway.ok
            ? `${gateway.url} 的用量读不到：${gateway.usageError}`
            : `连不上 ${gateway.url}：${gateway.error ?? ''}`}
        </Text>
      ))}
    </Stack>
  )
}
