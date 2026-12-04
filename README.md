# 模型速度 tok/s

Orca 右栏面板 + 状态栏，实时显示本机每个大模型请求的生成速度。

## 安装

```bash
orca plugin install li363920783/orca-tok-speed
```

它按 `trusted-worker` 运行，Orca 会先列出它要的权限，确认后带 `--approve <fingerprint>` 再执行一次
（退出码 3 = 需要确认）。只申请 `settings:own`（记住网关地址和刷新间隔），不联网到任何外部服务。

也可以在 Orca 桌面版 Settings → Plugins → Install from Git 里填仓库地址。
该插件已打上 `orca-plugin` 主题和 `vX.Y.Z` 标签，通常一小时内出现在
`https://onorca.dev/plugins/li363920783/orca-tok-speed` 和社区市场里。

## 要求

- Orca 桌面版 `>=1.4.248`（状态栏条目需要这个版本；插件服务只在桌面版运行，headless orcad 不加载插件）。
- 本机能访问 magpie 网关 `http://127.0.0.1:3425`。

## 数据来源

本机 magpie 网关（Claude Code 的 `ANTHROPIC_BASE_URL`，默认 `http://127.0.0.1:3425`）的
`/v1/magpie/trace`，无需密钥：

- **进行中**：magpie 自己维护的 token 估算 `estTok` 与字节时钟 `contentAt` 的增量之比 → 实时 tok/s。
  时钟 8 秒没动（模型在思考/等首字）显示「思考中」。
- **已完成**：精确的 `out / (ms - ttft)` → 每一步的真实解码速度。
- 模型名、effort、provider、会话目录（folder）一并带出，能认出是哪个会话/工作区在跑。
- 网关连不上时面板给出提示，状态栏显示 `tok/s –`。

## 配置（设置 → 插件）

- `gatewayUrl`：magpie 地址，默认 `http://127.0.0.1:3425`。
- `refreshMs`：轮询间隔，默认 2000 ms（每次拉取约 400 KB，不建议调低）。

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
- `src/worker.ts` — 轮询 magpie、算速率、更新状态栏、给面板推 `toks.changed`
- `src/panel.tsx` — 进行中 / 最近完成 列表，合计速率，空态与网关不可用提示
