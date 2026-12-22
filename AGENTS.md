<!-- BEGIN jstack:route -->

## JStack workflow

For code changes, reviews, debugging, or questions about this repository, load its `route` skill first (or read `.jstack/vendor/plugins/flow/skills/route/SKILL.md`), then use the installed `spec` and `pstack` skills directly. If `.jstack/vendor/` is missing, run `jstack hydrate`; without `jstack`, reproduce/inspect tests, make the minimal change, verify checks, and stop at PR-ready.

Skip routing for ordinary conversation or an explicit other workflow entry, while always keeping the repo delivery boundary: verify on the real surface and never merge, enable auto-merge, or push to the default branch unless explicitly named in the current message.

<!-- END jstack:route -->

# JSpace - 工作台开发仓库

首次克隆或新建 worktree 后，先在仓库根运行 `python3 scripts/hydrate-jstack.py`，再加载项目的 `route` 技能。详见 [开发环境](CONTRIBUTING.md#恢复项目工作流)。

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

1. 工程任务先走 JStack `route`；改代码前读 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。
2. 模板与技能是唯一生成物来源（改 `templates/` 与 `skills/`，勿反推已生成工作台）。
3. 改动涉及 `templates/` / `skills/` / `capabilities.yaml` 后必跑 `bun run scripts/gen-assets.ts` 并一并提交 `*.generated.ts` / `manifest.json`（故意删减技能时先跑 `GEN_ASSETS_ALLOW_MISSING=1 bun run scripts/gen-assets.ts` 再重跑普通模式）。
4. 已上线分发遵循 schema 兼容与升级路径，不静默破坏用户数据；自建真实工作台升级用 `jspace workspace upgrade`，勿测试性删改 `/Users/jionpz/jspace-work`。
5. 未经确认不擅自增删模板中的 domain/resource 或把一次性实验固化进官方模板/技能。

## Quality Checks

- `bun run cli/main.ts --version` & `/tmp/jspace-smoke` 冒烟（`init` → `status` → `doctor` → `workspace upgrade --dry-run`，测完删除 `/tmp` 目录）。
- `bunx tsc --noEmit && bun test && bun run scripts/verify-assets.ts` 全绿且 `verify-assets.ts` 无生成 diff。
- 命名统一：项目、CLI、技能、模板与文档统一使用 `jspace`，本仓库无残留 `hub.json` / `workspace/`。
