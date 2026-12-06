# 模型速度 tok/s

Orca 右栏面板 + 状态栏，实时显示每个大模型请求的生成速度，并带上网关统计的用量（花费、调用数、token、Top 模型、配额）。
可以同时填多个 magpie 网关（多台机器各跑一个），面板的 tok/s 和用量是各网关相加的总和。

## 安装

```bash
orca plugin install li363920783/orca-tok-speed
```

它按 `trusted-worker` 运行，Orca 会先列出它要的权限，确认后带 `--approve <fingerprint>` 再执行一次
（退出码 3 = 需要确认）。申请 `settings:own`（记住网关地址和刷新间隔）和 `agent:read`（读当前工作区有哪些 agent 在跑，
用来标出「当前会话」；v0.4.0 起，从旧版升级需要再确认一次），不联网到任何外部服务。

也可以在 Orca 桌面版 Settings → Plugins → Install from Git 里填仓库地址。
该插件已打上 `orca-plugin` 主题和 `vX.Y.Z` 标签，通常一小时内出现在
`https://onorca.dev/plugins/li363920783/orca-tok-speed` 和社区市场里。

## 要求

- Orca 桌面版 `>=1.4.248`（状态栏条目需要这个版本；插件服务只在桌面版运行，headless orcad 不加载插件）。
- 能访问 magpie 网关 `http://127.0.0.1:3425`（其它机器上的网关要能从这台机器连到，比如走 Tailscale）。

## 数据来源

本机 magpie 网关（Claude Code 的 `ANTHROPIC_BASE_URL`，默认 `http://127.0.0.1:3425`）的
`/v1/magpie/trace`，无需密钥：

- **进行中**：magpie 自己维护的 token 估算 `estTok` 与字节时钟 `contentAt` 的增量之比 → 实时 tok/s。
  时钟 8 秒没动（模型在思考/等首字）显示「思考中」。
- **已完成**：精确的 `out / (ms - ttft)` → 每一步的真实解码速度。
- 模型名、effort、provider、会话目录（folder）一并带出，能认出是哪个会话/工作区在跑。
- 网关连不上时面板给出提示，状态栏显示 `tok/s –`。

**按会话**（面板上方「按会话」）把每条 route 按 magpie 的 `session` 聚合成一行：名称取该会话最近一条带 folder 的 route 的 folder
（没有就用会话 id 前 8 位），带模型名（多于两个时列前两个 + `+N`）、进行中调用数、实时 tok/s 合计和最近活跃时间。
只列有调用在跑的会话，外加最近完成的至多 5 个；排序为实时速率降序、其次最近活跃。

当前聚焦工作区里 `working`/`blocked` 的 agent（宿主 `agents.list`，需要 `agent:read`）如果其 `sessionId` 能对上
trace 里的 `session`，该会话标「当前会话」并置顶。对不上、宿主不提供或调用出错时只是不显示这个标记，不影响其余会话。

**用量**（面板底部「用量」，今日 / 7 天 / 30 天）来自同一网关，无需密钥：

- `/v1/magpie/usage?period=…`：花费（USD）、调用数、输入/输出/缓存读 token、会话数、Top 5 模型、调用方分布。
  今日约 38 KB，跟随轮询、每分钟最多取一次；7 天（655 KB）和 30 天（1.4 MB）只在面板切到那一档时取。
- `/v1/magpie/statusline`：配额一行（49 字节）。
- 状态栏显示 `N tok/s · $今日花费`，悬停提示里有今日调用数和花费。
- 点状态栏（或命令面板里的「模型速度：刷新用量并打开面板」）会立刻刷新用量并把面板拉到右栏。
  Orca 没有给插件的「打开面板」接口，这一步是插件调用 `orca plugin open` 完成的；CLI 不可用时退回到切换右栏。

## 配置（设置 → 插件）

- `gatewayUrl`：magpie 地址，默认 `http://127.0.0.1:3425`。**多个网关用逗号分隔**（换行、空格也行，末尾斜杠和重复的地址会被去掉，最多 8 个），
  例如 `http://127.0.0.1:3425, http://100.64.0.10:3425`。只填一个时和以前完全一样。
- `refreshMs`：轮询间隔，默认 2000 ms（每个网关每次拉取约 400 KB，不建议调低）。

### 多网关怎么配

1. 每台跑着 Claude Code 的机器都有自己 loopback 上的 magpie（`127.0.0.1:3425`），别处连不上；
   要汇总就把那台机器的 3425 端口暴露到内网/Tailscale 地址（防火墙只放行自己的网段）。
2. 在桌面版 Orca 的 设置 → 插件 → 模型速度 tok/s 里，把各网关地址填进 `gatewayUrl`，逗号分隔，保存即可。
3. 面板底部会显示网关数量；某个网关连不上（或它的用量读不到）时，面板底部逐条列出地址和原因，其余网关照常显示。

### 汇总口径

- 每行 tok/s 按网关分别采样（不同网关的 route id 会撞），合并后先列正在生成的行（按开始时间倒序），再列最近完成的 6 行（跨网关按完成时间倒序）；
  每行带 `host:port` 标签，标明来自哪台机器。
- 合计 tok/s 和「进行中」数量是所有网关之和；状态栏显示的也是这个合计。
- 用量：每个网关各自取 `/v1/magpie/usage?period=…`，然后 **各网关相加** —— 花费、调用数、输入/输出/缓存读 token、未计价次数相加，
  **会话数也是相加**（同一个会话在两台机器上各算一次）；`since` 取各网关里最早的那个；
  Top 模型按 `provider/model` 合并、调用数和花费相加后取花费最高的 5 个；调用方按 id 合并、调用数相加后取最多的 5 个。
  某个网关的用量取不到就跳过它，不影响其它网关。
- 配额（`/v1/magpie/statusline`）每个网关一行，带网关标签。
- 任何一个网关连不上都不会让整个快照失败：只要还有一个网关正常就照常显示；全部连不上时面板提示「连不上本地网关」，
  状态栏显示 `tok/s –`。每个请求单独 4 秒超时。
- 今日用量跟随轮询、每个网关各自缓存 60 秒；7 天 / 30 天只在面板切档时取。

## 开发

```sh
orca plugin validate .
orca plugin test .
orca plugin check .
npx tsc -p .
orca plugin dev watch .   # 需要 Orca 桌面版（插件服务只在桌面版运行）
```

## 结构

- `src/protocol.ts` — 面板 ↔ worker 的类型契约
- `src/worker.ts` — 轮询 magpie、算速率、读用量、更新状态栏、给面板推 `toks.changed`
- `src/panel.tsx` — 进行中 / 最近完成 列表，合计速率，用量区，空态与网关不可用提示
- `src/node.d.ts` — worker 用到的几个 Node 内置模块的类型声明（仓库不带 @types/node）
