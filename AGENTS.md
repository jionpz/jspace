# JSpace - 工作台开发仓库

## Core Positioning

`JSpace` 是用户本地工作底座的**开发仓库**，负责 CLI、模板与官方技能源码（日常真实工作从 `jspace init` 生成的独立工作台开始；本仓库根目录不维护日常 `hub.json` / `workspace/`）。愿景与历史见 **`GOAL.md`**（最高对齐物）与 `docs/GOAL-HISTORY.md` / `docs/GOAL-REVIEW-2026-10.md`。

- **CLI (`cli/`, `core/`, `application/`, `adapters/`)**：四层架构见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)（`bun run cli/main.ts` 运行，`bun run build` 产出 `bin/jspace`）。核心命令：`init` / `status` / `brief` / `add` / `remember` / `project` / `cron` / `doctor` / `workspace`（`diff`/`upgrade`/`update`/`harness`/`skills`）+ `context`。
- **工作台模板 (`templates/`)**：去个人化种子模板；工作台 `AGENTS.md` 通过 `<!-- JSPACE:START -->…<!-- JSPACE:END -->` 受管块嵌入，入口在根（`AGENTS.md`/`README.md`/.gitignore/hook seed），其余官方资产在 `.jspace/`。
- **官方技能 (`skills/`，manifest 合计 7 个)**：5 个 workbench 技能——`jspace-use` / `asset-ingest` / `memory-recall` / `memory-writeback` / `weekly-review`（含 `report`/`consolidate`/`retro` 入口），物化至工作台 `.jspace/skills/` 并软链到 `.claude/skills/` `.opencode/skills/` `.agents/skills/`（用户自建 skill 真身放 `.agents/skills/<name>/`，根 `skills/<name>` 可选兼容软链，`workspace skills migrate|prune` 负责迁移与清理）；2 个 `scope: global` 机器级技能——`harness-config` 与 `jspace-adopt`（安装至 `~/.agents/skills/`）。**作用域不可互换**：upgrade/install 会清理用户级 workbench 残留并保护用户自建目录。
- **Harness 接线 (`adapters/harness/capabilities.yaml`)**：支持 Claude Code / OpenCode / Pi / Cursor（会话 + MCP 接线）+ Codex（headless cron）；Grok Build 已退役。**改接线只改 `capabilities.yaml` 与对应 seed**，不散改 adapter。
- **非目标与数据边界**：不自研常驻运行时、通用聊天客户端或记忆数据库；`gbrain` 外部依赖不封装（embedding/chat 走在线 provider 时注意敏感资料脱敏或用 `embed_skip: true`）；registry 绝对路径属本机真理，跨机通过 `local.bindings` + git/网盘分层同步。

## Modes & Language

- 默认 Development mode（修改本仓库）；默认中文回复（标识符与命令保持英文）。

## Development Workflow

1. 仓库工作流自足；改代码前读 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。日常查询、走读、排障与工程修改直接按本仓规范执行；个人端若已安装 JStack v7，独立架构设计、机制带教、影响评估、评审挑刺、多轮推敲、正式文档或显式点名重型编排时可按需直接调用目标 `pstack` / `matt` 技能，或直接读取已装 `route` `SKILL.md` 中投影的目标技能路径（按需查同目录宿主对照表）；本仓验收、复核与交付门禁以本文件与 CI 为准，自动交付默认止步于 `PR-ready`，合并边界见下方 `Review & Delivery Gates` 第 5 条。
2. 模板与技能是唯一生成物来源（改 `templates/` 与 `skills/`，勿反推已生成工作台）。
3. 改动涉及 `templates/` / `skills/` / `capabilities.yaml` 后必跑 `bun run scripts/gen-assets.ts` 并一并提交 `*.generated.ts` / `manifest.json`（故意删减技能时先跑 `GEN_ASSETS_ALLOW_MISSING=1 bun run scripts/gen-assets.ts` 再重跑普通模式）。
4. 已上线分发遵循 schema 兼容与升级路径，不静默破坏用户数据；自建真实工作台升级用 `jspace workspace upgrade`，勿测试性删改 `/Users/jionpz/jspace-work`。
5. 未经确认不擅自增删模板中的 domain/resource 或把一次性实验固化进官方模板/技能。

## Review & Delivery Gates

1. **先问边界**：涉及权限/凭据与安全红线、持久化 schema（`hub.json` / `local.json` / `cron.json` / manifest / journal）与迁移策略、对外 CLI 命令/参数契约、统计口径、官方模板 domain/resource/skill 增删、外部依赖变更，或推翻既有 ADR / 放宽门禁，仓库无现成规则支撑时必须先停手提问。
2. **合并前谁来验**：纯措辞/注释且不改行为的局部小改可自验并标 `复核：direct`；其余改动须由 1 个未参与编写的独立会话（独立工作树）在真实入口复核；触及权限/安全、schema/升级迁移、对外 CLI 契约、数据口径、CI 与合并/发版规则的改动须由 2 个互不知情的独立会话盲审（一路验收、一路只找反例）。
3. **怎样算不过**：仅三类判 `FAIL` 阻断——用户或调用方可见错误、必过门禁（`tsc` / `bun test` / `verify-assets.ts` / CLI 冒烟 / CI）不过、文档或规则自相矛盾（照着做会出错）；其余改进建议归入 `NOTES` 不拦交付。
4. **重验与止损**：复核后仅改措辞/注释自查即可；无冲突合入目标分支看新提交 CI 全绿；修复复核问题、解冲突或局部小改由 1 个新会话只验改动及受影响结论；新行为/换方案/大改按第 2 条重验。连续两轮 `FAIL` 立即停手，先写清并实验验证共同假设后再改；第三轮仍 `FAIL` 带证据交用户裁决。
5. **合并门禁**：PR 须非草稿、`verify` workflow（含 `cross-platform`）CI 全绿、无未决阻塞意见，且正文单列 `验证版本：<40位SHA>`（等于当前 PR head）与 `复核：<几> 轮，<结论>，<复核方>`（自验写 `复核：direct`）。仅用户**当前消息**明确指示时方可合并、开启 auto-merge 或直推默认分支（JStack v7 已移除 `here.md`「可以自己合」与 `config.json` `self_merge` 授权机制）；合并命令必带 `--match-head-commit <验证版本>`；禁止改分支保护或绕过红灯 CI。

## Quality Checks

- `bun run cli/main.ts --version` & `/tmp/jspace-smoke` 冒烟（`init` → `status` → `doctor` → `workspace upgrade --dry-run`，测完删除 `/tmp` 目录）。
- `bunx tsc --noEmit && bun test && bun run scripts/verify-assets.ts` 全绿且 `verify-assets.ts` 无生成 diff。
- 命名统一：项目、CLI、技能、模板与文档统一使用 `jspace`，本仓库无残留 `hub.json` / `workspace/`。
