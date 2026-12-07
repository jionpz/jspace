<!-- JSPACE:START -->
<!-- JSpace 工作台受管块。`jspace init` 嵌入、`jspace workspace upgrade` 仅更新本块内文本，块外用户内容永不覆盖。
     Brain operations 子块由 scripts/gen-assets.ts 从 SKILL.md frontmatter 渲染生成，勿手工编辑。 -->

# JSpace 工作台 - 本地工作控制平面

本目录由 JSpace CLI (`jspace init`) 生成，负责域路由、资源定位与共享记忆/资产协同：**rule 在 AGENTS、index 在 `.jspace/hub.json`、事实在 `gbrain`、重资产在 `filehub`、执行交给惯用 harness（支持 Pi、Claude Code、Codex、Cursor、Grok Build、OpenCode；前五者支持会话 hook/MCP，Codex 兼容 headless cron）、定时交给系统调度。** hermes（可选多端代理）仅按需提及。

> 完整治理、registry schema 与周期/写回细节见 `.jspace/skills/jspace-use/references/{governance,registry,gbrain}.md`，按需读取，不在此复制。

## Modes & Language

- 默认 Work mode；如需修改 JSpace CLI/模板/技能本体，前往 JSpace 开发仓库进入「开发模式」。默认使用中文回复（代码与标识符保留英文）。

## Daily Work Intake & Governance

非平凡工作按最小匹配路由：
- **域与资源**：先查 `.jspace/hub.json` 与 `workspace/<domain>/{README.md,domain.json}`。**初始无域**，仅跨会话复现时才新建；path 资源经 `.jspace/local.json` binding，每项恰好一个 `primary: true`。
- **工程仓库**：当 `.jspace/skills/jspace-jstack/SKILL.md` 存在且目标为已注册 Git 仓库时，可按仓库自身工程规范推进；不把开发工作流强装进工作台根。
- **官方 vs 用户技能**：官方 skill 在 `.jspace/skills/`（`.agents/skills/`、`.claude/skills/`、`.grok/skills/`、`.opencode/skills/` 为只读投影软链，勿手改）；用户自建放工作台根 `skills/`；机器级 `harness-config` / `jspace-adopt` 在 `~/.agents/skills/`（`jspace workspace skills install` 同步）。
- **常用命令**：`jspace status` / `jspace brief [<id>] [--handoff]` / `jspace add <file> --to <owner>` / `jspace remember <kind> --body "<fact>" --project <id>` / `jspace project <list|add|set-status|domain|resource|filehub|inbox>` / `jspace cron ...` / `jspace doctor --deep --fix`。

| Knowledge | Destination |
|---|---|
| 全局会话通用规范 | 用户级 `~/.agents/AGENTS.md`（若已配置） |
| 域/资源定位与流程 | `.jspace/hub.json` 与 `workspace/<domain>/{README.md,AGENTS.md,runbook.md}` |
| 持久事实、决策与资产指针 | `gbrain`（`project/*/state`、`decisions/`、`lessons/`、`knowledge/`、`assets/`） |
| 重资产本体 | 已注册的独立 `filehub` 目录 |

## Confirmation Rules

涉及以下动作前必须先征询确认：新建或删除域/资源/自建 skill；修改既有资源 notes/tags；启用 `.jspace/cron.json` 任务（出厂默认全 `enabled: false`）；或迁移/删除历史资产目录。

## End-of-Work Capture & Cron

- 会话中产生新决策、教训或项目状态推进时，运行 `memory-writeback`（或 `jspace remember`）写入 `gbrain` 并带唯一 `source:session` tag，写后必读回 revision（hook 轻提示只提醒、不代写）。
- 用户纠正文件归位偏好时沉淀到 `profile/filing-prefs`。
- `jspace cron failures` 汇总未 ack incident 与待决 pending；启用定时按 `jspace cron enable <id>` → `jspace cron run --id <id>` → `jspace cron install` 执行。

## Brain operations

<!-- JSPACE-BRAIN-OPS:BEGIN -->
- **jspace-use**: initialize jspace | setup jspace | configure jspace | first-use jspace | how to use jspace | 工作台怎么用 | maintain jspace | 维护工作台 | workspace upgrade | jspace doctor | cron failures | 故障排查 | workbench broken | registry broken | gbrain missing | wire gbrain | fresh environment
- **asset-ingest**: 资料入库 | 整理 inbox | 归位资料 | 把这份资料入库
- **memory-recall**: 找那个文件 | 查记忆 | 记忆里有没有 | 精准召回 | recall | find the file
- **memory-writeback**: 收工 | 写回记忆 | 记一下本次进展 | end of work | session end | writeback
- **weekly-review**: 生成周报 | 本周周报 | weekly report | 记忆巩固 | 巩固记忆 | consolidate | 周自省 | 每周复盘 | workbench retro
<!-- JSPACE-BRAIN-OPS:END -->

> 区间内由 `scripts/gen-assets.ts` 从 SKILL.md frontmatter `triggers` 渲染生成，勿手工编辑；改 triggers 后重跑 gen-assets。

## Quality Checks

- `.jspace/hub.json` 合法 JSON；已注册域含 `README.md` 与 `domain.json` 且 id 对齐；修改后 `jspace doctor --dir .` 无阻断 error；不在工作台内引入平行任务系统。

<!-- JSPACE:END -->
