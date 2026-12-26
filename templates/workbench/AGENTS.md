<!-- JSPACE:START -->
<!-- JSpace 工作台受管块。`jspace init` 嵌入、`jspace workspace upgrade` 仅更新本块内文本，块外用户内容永不覆盖。
     Brain operations 子块由 scripts/gen-assets.ts 从 SKILL.md frontmatter 渲染生成，勿手工编辑。 -->

# JSpace 工作台 - 本地工作控制平面

本目录由 JSpace CLI (`jspace init`) 生成，负责域路由、资源定位与共享记忆/资产协同：**rule 在 AGENTS、index 在 `.jspace/hub.json`、事实在 `gbrain`、重资产在 `filehub`、执行交给惯用 harness（支持 Pi、Claude Code、Codex、Cursor、OpenCode；Claude Code、Cursor、OpenCode、Pi 提供会话接线；Codex 用显式 brief，兼容 headless cron）、定时交给系统调度。** hermes（可选多端代理）仅按需提及。

> 完整治理、registry schema 与周期/写回细节见 `.jspace/skills/jspace-use/references/{governance,registry,gbrain}.md`，按需读取，不在此复制。

## Modes & Language

- 默认 Work mode；如需修改 JSpace CLI/模板/技能本体，前往 JSpace 开发仓库进入「开发模式」。默认使用中文回复（代码与标识符保留英文）。

## Daily Work Intake & Governance

非平凡工作按最小匹配路由：
- **域与资源**：先查 `.jspace/hub.json` 与 `workspace/<domain>/{README.md,domain.json}`。**初始无域**，仅跨会话复现时才新建；path 资源经 `.jspace/local.json` binding，每项恰好一个 `primary: true`。
- **工程仓库**：目标为已注册 Git 仓库时，进入该仓库目录按其自足规范（`AGENTS.md`）与测试推进（可选配合 `jspace context project-start` 或个人端安装的工程插件）；不把开发工作流强装进工作台根，长期记忆仍统一经 `memory-writeback` 写回。
- **日常非平凡任务提质**：常规资料入库、记忆查写、周期周报/自省与单步查询直通对应技能；遇到想法模糊需理清分歧、服务/调度排障与数字核查、运维或配置变更前影响评估、高影响方案挑刺或重要文稿打磨/跨会话交接时，动手前先读 `.jspace/skills/jspace-use/references/daily-playbook.md` 并按其完成标志收口（不在工作台根运行代码仓 Git/PR 交付流）。
- **官方 vs 用户技能**：官方 skill 在 `.jspace/skills/`（`.agents/skills/`、`.claude/skills/`、`.opencode/skills/` 为只读投影软链，勿手改）；用户自建 skill 真身放 `.agents/skills/<name>/`（工作台根 `skills/<name>` 可保留指向 `../.agents/skills/<name>` 的兼容软链，旧根真目录用 `jspace workspace skills migrate` 迁移）；机器级 `harness-config` / `jspace-adopt` 在 `~/.agents/skills/`（`jspace workspace skills install` 同步）。
- **只读起点**：`jspace status` 看工作台，`jspace brief [<id>] [--handoff]` 做交接，`jspace doctor --deep` 查故障。只查、只概括、只定位不授予写入权限；需要修复时再进入对应 Skill 的写入分支。

| Knowledge | Destination |
|---|---|
| 全局会话通用规范 | 用户级 `~/.agents/AGENTS.md`（若已配置） |
| 域/资源定位与流程 | `.jspace/hub.json` 与 `workspace/<domain>/{README.md,AGENTS.md,runbook.md}` |
| 持久事实、决策与资产指针 | `gbrain`（`project/*/state`、`decisions/`、`lessons/`、`knowledge/`、`assets/`） |
| 重资产本体 | 已注册的独立 `filehub` 目录 |

## Confirmation Rules

高确定度只支持提出建议，不能代替授权。涉及以下动作前必须先征询确认：新建或删除域/资源/自建 skill；修改既有资源 notes/tags；启用 `.jspace/cron.json` 任务（出厂默认全 `enabled: false`）；或迁移/删除历史资产目录。

## End-of-Work Capture & Cron

- 会话有明确写回授权且有值得跨会话保留的新事实时，交给 `memory-writeback`；hook 只提醒，不代写。
- 一次文件归位或纠正只适用于本次。只有用户明确要求长期采用时才进入政策反馈流程；GBrain 可保留理由，不能代替 FileHub 政策。
- `jspace cron failures` 汇总未 ack incident 与待决 pending；启用定时按 `jspace cron enable <id>` → `jspace cron run --id <id>` → `jspace cron install` 执行。

## Brain operations

<!-- JSPACE-BRAIN-OPS:BEGIN -->
- **jspace-use**: 新建 JSpace 工作台 | set up this JSpace workbench | diagnose JSpace cron | 工作台怎么用 | 定位工作台资源 | 生成项目交接简报 | 检查工作台 gbrain 接线 | jspace doctor | jspace cron failures | jspace workspace upgrade | JSpace 连接 1Password | jspace secret route | jspace secret local list
- **asset-ingest**: 资料入库 | 归档工程资料包 | 整理 FileHub 收件箱 | 批量整理 _inbox | 确认 FileHub 归位规则 | 治理 FileHub | 整理已有资产 | archive files into FileHub
- **memory-recall**: 查项目记忆 | 找之前归档的文件 | 核对原件里的数字 | 查当时为什么这么决定 | 找上次的周报 | verify a past decision
- **memory-writeback**: 写回项目记忆 | 收工并保存进展 | 记下这次决定 | 保存任务检查点 | 纠正长期偏好 | save a project decision
- **weekly-review**: 生成项目周报 | 补写上周周报 | generate a weekly report | 巩固本周记忆 | consolidate weekly memory | 工作台周自省 | workbench retro
<!-- JSPACE-BRAIN-OPS:END -->

> 区间内由 `scripts/gen-assets.ts` 从 SKILL.md frontmatter `triggers` 渲染生成，勿手工编辑；改 triggers 后重跑 gen-assets。

## Quality Checks

- `.jspace/hub.json` 合法 JSON；已注册域含 `README.md` 与 `domain.json` 且 id 对齐；修改后 `jspace doctor --dir .` 无阻断 error；不在工作台内引入平行任务系统。

<!-- JSPACE:END -->
