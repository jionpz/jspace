# JSpace

JSpace 是**用户拥有的、可移植的个人 AI 工作底座**，让同一项工作跨会话、跨工具持续推进。本仓库维护 CLI（TypeScript/Bun，编译产出 `bin/jspace`）、工作台模板（`templates/`）与官方技能（`skills/`）；实际工作在用户用 `jspace init` 生成的独立工作台进行。目标与复审见 [GOAL.md](./GOAL.md)、[历史证据](./docs/GOAL-HISTORY.md) 与 [2026-10 复审](./docs/GOAL-REVIEW-2026-10.md)。

## 快速安装与初始化

```bash
# macOS / Linux（两段式安全安装）
curl -fsSL https://raw.githubusercontent.com/jionpz/jspace/main/install/install.sh -o /tmp/jspace-install.sh && bash /tmp/jspace-install.sh

# Windows PowerShell
irm https://raw.githubusercontent.com/jionpz/jspace/main/install/install.ps1 -OutFile $env:TEMP\jspace-install.ps1
powershell -ExecutionPolicy Bypass -File $env:TEMP\jspace-install.ps1
```

一步生成工作台（含注册 filehub、同步 global skills、检测并接线本地 harness）：

```bash
jspace init --dir ~/jworkspace --filehub ~/filehub
jspace status --dir ~/jworkspace
jspace doctor --dir ~/jworkspace
```

## CLI 主命令面

| 命令 | 用途 |
|---|---|
| `jspace init` | 一步初始化工作台（可选 `--filehub` / `--no-wire` / `--force` / `--dry-run`） |
| `jspace status` | 一屏工作台看板：健康摘要、inbox 积压、pending 与 cron 状态 |
| `jspace status --attention [--json]` | [哪些事在等我决定？](./docs/attention.md) 只读汇总活跃项目已登记的任务文档，分开列出待决事项、到点复查、冲突和未核实项目 |
| `jspace brief` | 生成项目简报或导出交接包（`--task` / `--json` / `--handoff`）。生成前核对[共享来源与项目资料的读取范围](./skills/jspace-use/SKILL.md#简报读取范围)。仅用 `--verify-handoff` 校验已有包时不重新采集。 |
| `jspace add <src> --to <owner>` | 资料入库：归档文件或包、验证索引与 GBrain 指针；也可复用已存在的原件 |
| `jspace remember <kind> --body "<text>" --project <id> --origin <source>` | 快速写回 `state` / `decision` / `lesson` / `record` / `knowledge` / `profile` 到 GBrain。每次显式选择 `user_said`、`tool_output` 或 `inferred`；来源不是写入授权。恢复时看实际 pending 回执。 |
| `jspace memory-review --source <id> \| <queue\|answer\|reopen\|config\|report>` | 预览 Morning Note，或运行低注意力 Active Memory Review（发现/预算、回答写回与读回校验、指标报告） |
| `jspace project <list\|add\|set-status\|domain\|resource\|filehub\|inbox>` | 项目、域、资源、filehub（`plan`/`apply`/`govern`/`feedback`）与 `_inbox` 阻塞/重试治理 |
| `jspace secret route 1password <manage\|browser\|task>` | [1Password 官方入口路由](./skills/jspace-use/references/access-routing.md)，不读取、存储或打印凭据 |
| `jspace secret local <list\|add\|rotate\|remove>` | [本地模式](./skills/jspace-use/references/access-routing.md#本地模式macos)：按项目管理 macOS 钥匙串条目，不经过 1Password |
| `jspace cron <add\|list\|remove\|enable\|disable\|install\|uninstall\|run\|status\|failures\|ack>` | 跨平台系统定时（macOS launchd / Linux crontab / Windows schtasks）与 incident 追踪 |
| `jspace doctor [--deep] [--fix]` | 静态与跨库（filehub/gbrain/mileage）健康审计，及安全机械漂移一键修复 |
| `jspace workspace <diff\|upgrade\|bind\|export\|verify-backup\|restore\|pending\|update\|harness\|skills>` | 模板安全升级/回滚、local binding 维护、可移植备份校验恢复、pending 治理、自更新、harness 状态/接线与 skills（`install`/`migrate`/`prune`） |
| `jspace context project-start` | [原仓只读上下文预览](./docs/integrations/project-start.md)，仅显式授权给 Claude Code、Pi、OMP 或 Codex 的项目 |
| `jspace context` / `jspace update` | 协议层：各 harness 会话 hook 上下文注入（`session-start`/`turn`/`pre-compact`/`session-end`）与自更新别名 |

`jspace memory-review --source default` 使用本机 GBrain 的 Morning Note 进行非变更预览（最多读取 5 条原生记录，保留原生 ID、证据和覆盖度）；`jspace memory-review queue / answer / reopen / config / report` 在此基础上提供显式 opt-in 的每日 0–5 题主动记忆审查闭环（默认关闭定时推送，不伪造未验证 BOT 推送；无高价值候选不提问；写回强制 CAS、禁止未授权删除与伪造 `user_confirmed`，写后必做 `get_page` 读回核验并用 `jspace` pending 信封兜底）。

`memory-review report` 只描述本地活动。按本地日期去重，同日有记忆提问和非暂缓答复才计入 `sampleDays`，不足 14 个样本日为 `inconclusive`；`evaluated` 只是描述性统计。样本量不是交付门槛，不要求开启试用或采集使用数据；零题日无需凑数。旧 JSON 的 `recall*` 仅代表即时写后读回；Morning Note 对照、人工用时与问题价值、跨会话召回需另行验证。

> **FileHub V9 与灾备边界**：`project filehub upgrade` 不自动迁移存量；所有资产保留普通文件管理器可读性；日常自然语言归档（`jspace add` / `asset-ingest`）可附带业务上下文并维护只读离线 `JSPACE:ASSET-NAV` 事项导航，历史存量通过 `project filehub plan --backfill` 与分项作用域授权 `apply --plan` 完成，定期增量治理 `project filehub govern` 复用每日注意力预算且不隐式移动/删除文件；真实 FileHub 试用指标（盘点覆盖、全候选分母、自动完成率、人工查找耗时与样本不足标记 `inconclusive`）与 `#91` 观察窗合并在本地工作台记录，不提交公开仓库；`workspace export` 默认不含外部 GBrain 数据（`memory_status: external_not_included`），单机锁不防跨机并发写入，非 Markdown 外链不纳入自动引用重写。详情见 [docs/PLATFORMS.md](./docs/PLATFORMS.md) 与工作中心 `README.md` 契约块。

新建的 `workspace export` 默认不收录与 FileHub 路径规则匹配的敏感文件和目录；工作台、FileHub 和显式加入的 GBrain 都适用。导出结果只给跳过数量，不列名称；这些条目不会恢复。路径排除不是内容扫描，勿把凭据写进普通文档；旧备份不会被重写，也不会因此变安全。请单独按凭据存储方的方式做恢复准备。

官方周任务按本地最后一个完整周验收，不以 harness 的退出码或回答为完成凭据。周报校验文件、索引与 GBrain 指针，巩固与自省核对目标周页面；产物缺失或覆盖不全可在 `jspace cron failures` 看到，并可在同日重跑。已有工作台先用 `jspace workspace upgrade --dry-run` 看模板变化；升级不覆盖用户的 `.jspace/cron.json`，纯文本自定义任务也不套用这组验收。

## Harness 与 Skills 布局

日常工作直接说目标，例如“今天哪些事等我拍板”或“核对两份账单，只解释差额”。工作台主动查证、给建议，草稿留在会话里。保存、分发和执行按各自授权处理。见[工作台分工与可选的 JStack 接入](./docs/integrations/jstack.md)。

- **Harness 单一事实源**：`adapters/harness/capabilities.yaml` 驱动 **Claude Code / OpenCode / Pi / Cursor / Codex**（前四者支持会话 hook 与 `workspace harness wire`，Codex 兼容 headless cron；Grok Build 已退役）。详情见 [docs/PLATFORMS.md](./docs/PLATFORMS.md)。
- **Skills (`skills/`)**：5 个 workbench 技能（`jspace-use` / `asset-ingest` / `memory-recall` / `memory-writeback` / `weekly-review`）物化进工作台 `.jspace/skills/`；用户自建 skill 真身放 `.agents/skills/<name>/`（根 `skills/<name>` 可选兼容软链，`workspace skills migrate` 迁移、`workspace skills prune` 清理退役/失效投影）；2 个 `scope: global` 机器级技能（`harness-config` / `jspace-adopt`）同步到 `~/.agents/skills/`，manifest 合计 7 个。修改技能后用[路由与写入边界用例](./docs/skill-routing-evals.md)对照旧版，不把静态扫描当模型效果。

## 仓库结构与开发验证

- `core/` → `application/` → `adapters/` → `cli/`：四层架构说明见 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)。
- `scripts/gen-assets.ts`（嵌入模板/skills/capabilities 到 `cli/*.generated.ts`）与 `scripts/verify-assets.ts`（manifest、refs、freshness 与 harness 一致性统一检查）。
- 开发验证命令：

```bash
bunx tsc --noEmit && bun test && bun run scripts/verify-assets.ts && bun run build
```

- 工程任务遵循 [AGENTS.md](./AGENTS.md) 与 [CONTRIBUTING.md](./CONTRIBUTING.md)（可选配合个人安装的 JStack v7 技能索引与上游技能插件），安全与授权见 [SECURITY.md](./SECURITY.md)、[LICENSE](./LICENSE)。
