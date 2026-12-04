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
import type { TokRow, TokSnapshot } from './protocol'

/** What the worker last reported; null until it answers. */
const snapshot = atom<TokSnapshot | null>(null)

const decimals = (n: number) => (n >= 100 ? Math.round(n).toString() : n.toFixed(1))

function badger(row: TokRow) {
  if (row.phase === 'streaming' && row.live !== null) return `⚡ ${decimals(row.live)} tok/s`
  if (row.phase === 'streaming') return '采集中'
  if (row.decode !== null) return `${decimals(row.decode)} tok/s`
  return '—'
}

function RowView({ row }: { row: TokRow }) {
  const sub = [row.folder, row.effort ? `effort ${row.effort}` : null, row.provider].filter(Boolean).join(' · ')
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

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('toks.changed', (payload) => set(snapshot, payload)))
  void plugin.request('toks.snapshot').then((answer) => set(snapshot, answer), () => undefined)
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

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading>模型速度</Heading>
        <Badge tone={data.totalLive !== null ? 'accent' : 'neutral'}>
          {data.totalLive !== null ? `合计 ${decimals(data.totalLive)} tok/s` : '空闲'}
        </Badge>
      </Row>

      {active.length === 0 ? (
        <EmptyState title="当前没有模型在生成" description="按设置的间隔刷新；生成时会显示实时 tok/s。" icon="gauge" />
      ) : (
        <Stack gap="sm">
          {active.map((row) => (
            <RowView row={row} key={row.id} />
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
            <RowView row={row} key={row.id} />
          ))}
        </Stack>
      ) : null}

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
          {data.gateway} · {data.activeCount} 个进行中
        </Text>
      </Row>
    </Stack>
  )
}
