# Harness wiring reference

> 机器级全局入口接线（`~/.agents/AGENTS.md`）见全局 skill **`harness-config`**（`jspace workspace skills install` 同步到 `~/.agents/skills/`）。本文件为工作台侧权威支持集（与 `adapters/harness/capabilities.yaml` 一致）。

支持集 = **五个会话 harness（Claude Code / Grok Build / OpenCode / Pi / Cursor）+ Codex（headless cron；无会话 hook）**。统一工作台接线入口：`jspace workspace harness wire --harness <claude|grok|opencode|cursor|pi> --dir .`（按 `$GBRAIN_BIN` → PATH 解析 `gbrain`，合并+备份对应配置文件；Codex 不代写 `~/.codex/config.toml`）。运行态逐宿主信任与配置状态由 `jspace workspace harness status --dir .` 核验。

## Harness 能力矩阵（rendered from capabilities.yaml，由 verify-assets.ts 校验）

| harness | surface / handoff | headless(cron) | sessions | mcp_config | hook_format | lifecycle: start/end/fallback/crash |
|---|---|---|---|---|---|---|
| Claude Code | `cli` / `hook_and_brief` | `claude -p …` | SessionStart / UserPromptSubmit | `~/.claude.json` | `.claude/settings.json` | best_effort / manual / manual / best_effort |
| Grok Build | `cli` / `hook_and_brief` | `grok -p …` | SessionStart / UserPromptSubmit / PreCompact / SessionEnd | `~/.grok/config.toml` | `.grok/hooks/jspace.json` | best_effort / best_effort / manual / best_effort |
| OpenCode | `cli` / `hook_and_brief` | `opencode run --auto …` | V1: created / idle / compacting；V2: prompt / experimental.idle | `~/.config/opencode/opencode.json` | `.opencode/plugins/jspace.ts` | best_effort / manual / manual / best_effort |
| Pi | `cli` / `hook_and_brief` | `pi -p …` | session_start / before_agent_start | `~/.pi/agent/mcp.json` | `~/.pi/agent/extensions/jspace/index.ts` | best_effort / manual / manual / best_effort |
| Cursor | `desktop_ide` / `hook_and_brief` | 无（IDE-only） | sessionStart | `~/.cursor/mcp.json` | `.cursor/hooks.json` | best_effort / manual / manual / manual |
| Codex | `cli` / `explicit_brief` | `codex exec …` | — | 手工配置 | — | manual / manual / manual / best_effort |

## 多入口（CLI / Desktop IDE / Remote Bot）交接与降级矩阵

1. **CLI 与 Desktop IDE（`claude`, `grok`, `opencode`, `pi`, `cursor` — `hook_and_brief`）**：
   - 会话启始 hook 在宿主授权后调用 `jspace context session-start --harness <name>` 注入当前上下文并记录逐宿主运行回执（`.jspace/state/briefing.json`）。
   - 若宿主未授信或未执行 hook，`jspace workspace harness status` 显示 `config_written_unverified` / `untrusted_or_stale`（不同宿主的回执互相隔离，互不掩盖）。
2. **无 hook 入口 / Remote Bot（`codex`, `remote_bot` 聊天机器人等 — `explicit_brief`）**：
   - 交出前生成带完整性摘要的交接 packet：`jspace brief alpha --task release --handoff > handoff.md`（换成实际项目、任务和获准的新路径；无任务时省略 `--task release`，不要覆盖旧包）。
   - 接手前校验：`jspace brief --verify-handoff handoff.md`。摘要一致只能证明完整性，需另核来源、待提交检查点与覆盖缺口。获准保存新事实时转 `memory-writeback`，不因交接自动写入。

- **分级语义**（不在 best_effort/manual 路径虚报「自动」）：
  - `automated`：有 CI/测试可复现保证的路径（如 cron argv 组装）。
  - `best_effort`：hook/plugin 机制存在，但依赖用户宿主与审批生效。
  - `manual`：无内置 hook 机制，须用户或 agent 显式触发（例如 `memory-writeback` 与 `explicit_brief`；Claude Code 与 Cursor 会丢弃 SessionEnd 输出，故不接线 dead hook）。
  - `unsupported`：机制不存在（如 Cursor 无 headless CLI，Codex 无 session hook）。
- **已改 seed 保护**：本地改过的 `.claude/settings.json` 等 seed 在 `jspace workspace upgrade` 中会被保留为 `skip`；如需恢复，先对比备份，再按批准范围处理。
- **hermes（可选）**：仅提及存在，不主动安装或推广。Windows 下 stdio MCP `command` 须写可执行全路径。

OpenCode 2 在新的用户请求前刷新会话简报，用命名的 session instruction 保留到压缩之后；空闲时更新失败提醒，让下一个请求可见，不再开一个模型回合。升级已有工作台可运行 `jspace workspace upgrade`；已自定义的 seed 不会被覆盖。
